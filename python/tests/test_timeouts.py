import asyncio
import json
import logging
import threading
import time
from collections.abc import Callable, Coroutine, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from typing import Any

import anyio
import httpx2
import pytest
import trio
from event_loops import ASYNC_EVENT_LOOPS, EVENT_LOOPS, call_failing_function
from scripted_provider import FIVE, WRITE_ANSWER, ScriptedProvider, ToolCalls, write_answer

from trypatch import (
    AiInvestigation,
    Claude,
    InvestigationBehavior,
    InvestigationMemory,
    ResolvedOutcome,
    Tool,
    TrypatchConfigError,
    TrypatchTimeoutError,
    tool,
    trypatch,
)

# Its search patterns take a while to compile on first use, which would use up the short timeouts here.
WITHOUT_REDACTION: dict[str, Any] = {"redact_config": False}


def get_price(ai_investigation: AiInvestigation, *, event_loop: str | None, timeout_ms: int | None = None) -> int:
    price: int = call_failing_function(trypatch(ai_investigation=ai_investigation, timeout_ms=timeout_ms), event_loop)
    return price


def investigate(*replies: httpx2.Response | str | ToolCalls, is_async: bool, **options: Any) -> AiInvestigation:
    provider = ScriptedProvider("claude", replies)
    return AiInvestigation(
        investigation_provider=provider.create_options(is_async=is_async), **WITHOUT_REDACTION, **options
    )


def create_slow_tool(*, is_async: bool, seconds: float) -> Tool[..., Any]:
    def list_price() -> int:
        """Returns the list price."""
        time.sleep(seconds)
        return 7

    async def list_price_async() -> int:
        """Returns the list price."""
        await anyio.sleep(seconds)
        return 7

    return tool(name="list_price")(list_price_async if is_async else list_price)


@tool(timeout_ms=50)
async def find_slowly() -> int:
    """Finds the price."""
    await anyio.sleep(0.3)
    return 7


class SlowProvider:
    """Never answers, but sends blanks to keep the connection open."""

    def __init__(self, url: str) -> None:
        self.url = url
        self.sent_blanks = 0


@pytest.fixture
def slow_provider() -> Iterator[SlowProvider]:
    # Creating the first client of a process loads modules, which would use up most of the short timeout.
    httpx2.Client().close()
    is_stopped = threading.Event()

    class SlowHandler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(200)
            self.end_headers()
            while not is_stopped.wait(0.05):
                try:
                    self.wfile.write(b" ")
                except OSError:
                    return
                provider.sent_blanks += 1

        def log_message(self, format: str, *args: object) -> None: ...

    with ThreadingHTTPServer(("127.0.0.1", 0), SlowHandler) as server:
        threading.Thread(target=server.serve_forever).start()
        provider = SlowProvider(f"http://127.0.0.1:{server.server_port}")
        yield provider
        is_stopped.set()
        server.shutdown()


@EVENT_LOOPS
def test_stops_waiting_for_a_provider(
    event_loop: str | None, slow_provider: SlowProvider, caplog: pytest.LogCaptureFixture
) -> None:
    ai_investigation = AiInvestigation(
        investigation_provider=Claude(api_key="key", base_url=slow_provider.url), **WITHOUT_REDACTION
    )
    started = time.monotonic()
    with pytest.raises(ValueError, match="no price"):
        get_price(ai_investigation, event_loop=event_loop, timeout_ms=800)
    # A little less than 0.8, because the last moments count as no time left. Much more on a busy machine.
    assert 0.75 < time.monotonic() - started < 10
    assert "TrypatchTimeoutError: Investigation timed out after 800 ms" in caplog.text
    assert slow_provider.sent_blanks > 1


@EVENT_LOOPS
def test_a_model_can_think_longer_than_the_clients_own_timeout(event_loop: str | None) -> None:
    timeouts: list[dict[str, float | None]] = []

    def answer(request: httpx2.Request) -> httpx2.Response:
        timeouts.append(request.extensions["timeout"])
        return httpx2.Response(200, text=json.dumps(WRITE_ANSWER["claude"](FIVE)))

    transport = httpx2.MockTransport(answer)
    http_client = (
        httpx2.Client(transport=transport, timeout=5)
        if event_loop is None
        else httpx2.AsyncClient(transport=transport, timeout=5)
    )
    provider = Claude(api_key="key", http_client=http_client)
    assert get_price(AiInvestigation(investigation_provider=provider), event_loop=event_loop) == 5
    [timeout] = timeouts
    assert set(timeout.values()) == {None}


def test_asks_nobody_when_the_time_is_already_over() -> None:
    def sanitize_slowly(arguments: dict[str, Any]) -> dict[str, Any]:
        time.sleep(0.1)
        return arguments

    provider = ScriptedProvider("claude", [FIVE])
    ai_investigation = AiInvestigation(
        investigation_provider=provider.create_options(is_async=False),
        investigation_behavior=InvestigationBehavior(sanitize_args=sanitize_slowly),
        **WITHOUT_REDACTION,
    )
    with pytest.raises(ValueError, match="no price"):
        get_price(ai_investigation, event_loop=None, timeout_ms=50)
    assert provider.requests == []


@EVENT_LOOPS
def test_stops_waiting_to_ask_again(event_loop: str | None, caplog: pytest.LogCaptureFixture) -> None:
    overloaded = httpx2.Response(529, headers={"retry-after": "30"}, text="overloaded")
    started = time.monotonic()
    with pytest.raises(ValueError, match="no price"):
        get_price(investigate(overloaded, is_async=event_loop is not None), event_loop=event_loop, timeout_ms=100)
    assert time.monotonic() - started < 2
    assert "Investigation timed out after 100 ms" in caplog.text


def test_a_wait_that_ends_slightly_early_still_ends_the_investigation(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    now_seconds = 0.0

    def sleep(seconds: float) -> None:
        nonlocal now_seconds
        now_seconds += seconds - 0.03

    clock = SimpleNamespace(monotonic=lambda: now_seconds, sleep=sleep)
    monkeypatch.setattr("trypatch.investigation.runtimes.time", clock)
    overloaded = httpx2.Response(529, headers={"retry-after": "30"}, text="overloaded")
    with pytest.raises(ValueError, match="no price"):
        get_price(investigate(overloaded, is_async=False), event_loop=None, timeout_ms=100)
    assert "Investigation timed out after 100 ms" in caplog.text


@ASYNC_EVENT_LOOPS
def test_tells_the_ai_that_a_tool_timed_out(event_loop: str) -> None:
    calls: ToolCalls = [{"name": "find_slowly", "input": {}}]
    provider = ScriptedProvider("claude", [calls, FIVE])
    ai_investigation = AiInvestigation(
        investigation_provider=provider.create_options(is_async=True),
        investigation_tools=[find_slowly],
        **WITHOUT_REDACTION,
    )
    assert get_price(ai_investigation, event_loop=event_loop, timeout_ms=10_000) == 5
    assert "TrypatchTimeoutError: Tool find_slowly timed out after 50 ms" in provider.requests[1]


@ASYNC_EVENT_LOOPS
def test_a_result_tool_that_times_out_fails(event_loop: str) -> None:
    outcomes: list[ResolvedOutcome] = []
    ai_investigation = investigate(
        write_answer({"type": "resultTool", "toolName": "find_slowly", "input": {}}),
        is_async=True,
        result_tools=[find_slowly],
        on_ai_investigation_end=lambda _failed_call, outcome: outcomes.append(outcome),
    )
    with pytest.raises(ValueError, match="no price"):
        get_price(ai_investigation, event_loop=event_loop)
    [outcome] = outcomes
    assert isinstance(outcome.error, TrypatchTimeoutError)


@EVENT_LOOPS
def test_memory_doesnt_blame_a_tool_for_the_investigations_timeout(
    event_loop: str | None, caplog: pytest.LogCaptureFixture
) -> None:
    class Store:
        def __init__(self) -> None:
            self.texts: dict[str, str] = {}

        def get(self, key: str) -> str | None:
            return self.texts.get(key)

        def set(self, key: str, value: str) -> None:
            self.texts[key] = value

    outcome_expression = "{'type': 'resultTool', 'toolName': 'list_price', 'input': {}}"
    learned_answer = write_answer(
        {"type": "resultTool", "toolName": "list_price", "input": {}},
        memory={"matcher": "true", "builder": {"steps": [], "outcomeExpression": outcome_expression}},
    )
    store = Store()
    ended: list[ResolvedOutcome] = []
    ai_investigation = investigate(
        learned_answer,
        is_async=event_loop is not None,
        result_tools=[create_slow_tool(is_async=event_loop is not None, seconds=1.2)],
        memory=InvestigationMemory(store=store, namespace="get_price"),
        on_ai_investigation_end=lambda _failed_call, outcome: ended.append(outcome),
    )
    with pytest.raises(ValueError, match="no price"):
        get_price(ai_investigation, event_loop=event_loop, timeout_ms=800)
    assert "Investigation timed out after 800 ms" in caplog.text
    assert ended == []
    [text] = store.texts.values()
    stored = json.loads(text)
    assert (len(stored["entries"]), stored.get("failedEntries", [])) == (1, [])


@ASYNC_EVENT_LOOPS
def test_an_async_function_doesnt_wait_for_a_sync_tool_after_the_timeout(event_loop: str) -> None:
    calls: ToolCalls = [{"name": "list_price", "input": {}}]
    slow_tool = create_slow_tool(is_async=False, seconds=1)
    started = time.monotonic()
    with pytest.raises(ValueError, match="no price"):
        get_price(
            investigate(calls, is_async=True, investigation_tools=[slow_tool]), event_loop=event_loop, timeout_ms=100
        )
    assert time.monotonic() - started < 0.8


def test_starts_no_more_tools_of_a_sync_function_after_the_timeout() -> None:
    runs: list[str] = []

    @tool
    def find(sku: str) -> None:
        """Finds."""
        runs.append(sku)
        time.sleep(0.6)

    calls = [{"name": "find", "input": {"sku": sku}} for sku in ("a", "b", "c")]
    with pytest.raises(ValueError, match="no price"):
        get_price(investigate(calls, is_async=False, investigation_tools=[find]), event_loop=None, timeout_ms=500)
    assert runs == ["a"]


@ASYNC_EVENT_LOOPS
def test_a_tools_own_timeout_error_stays_its_own(event_loop: str) -> None:
    @tool(timeout_ms=10_000)
    async def find() -> None:
        """Finds."""
        raise TimeoutError("database is slow")

    calls: ToolCalls = [{"name": "find", "input": {}}]
    provider = ScriptedProvider("claude", [calls, FIVE])
    ai_investigation = AiInvestigation(
        investigation_provider=provider.create_options(is_async=True), investigation_tools=[find], **WITHOUT_REDACTION
    )
    assert get_price(ai_investigation, event_loop=event_loop) == 5
    assert '"TimeoutError: database is slow"' in provider.requests[1]


async def cancel_asyncio_task(call: Callable[[], Coroutine[Any, Any, int]], has_started: anyio.Event) -> None:
    task = asyncio.create_task(call())
    await has_started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task


async def cancel_trio_nursery(call: Callable[[], Coroutine[Any, Any, int]], has_started: anyio.Event) -> None:
    async with trio.open_nursery() as nursery:
        nursery.start_soon(call)
        await has_started.wait()
        nursery.cancel_scope.cancel()


@pytest.mark.parametrize(
    ("event_loop", "cancel"), [("asyncio", cancel_asyncio_task), ("trio", cancel_trio_nursery)], ids=["asyncio", "trio"]
)
def test_cancelling_a_call_stops_its_investigation(
    event_loop: str,
    cancel: Callable[[Callable[[], Coroutine[Any, Any, int]], anyio.Event], Coroutine[Any, Any, None]],
    caplog: pytest.LogCaptureFixture,
) -> None:
    ended: list[str] = []

    async def cancel_while_a_tool_runs() -> None:
        has_started = anyio.Event()

        @tool
        async def find() -> None:
            """Finds."""
            has_started.set()
            try:
                await anyio.sleep(30)
            finally:
                ended.append("tool")

        calls: ToolCalls = [{"name": "find", "input": {}}] * 2
        ai_investigation = investigate(
            calls,
            is_async=True,
            investigation_tools=[find],
            on_ai_investigation_end=lambda _failed_call, _outcome: ended.append("investigation"),
        )

        @trypatch(ai_investigation=ai_investigation, timeout_ms=30_000)
        async def fail() -> int:
            raise ValueError

        await cancel(fail, has_started)

    anyio.run(cancel_while_a_tool_runs, backend=event_loop)
    assert ended == ["tool", "tool"]
    assert [record for record in caplog.records if record.levelno >= logging.WARNING] == []


def test_rejects_a_timeout_nothing_could_meet() -> None:
    with pytest.raises(TrypatchConfigError, match="has to be more than 0"):
        get_price(investigate(is_async=False), event_loop=None, timeout_ms=0)
    with pytest.raises(TrypatchConfigError, match="tool find has to be more than 0"):

        @tool(timeout_ms=-5)
        async def find() -> None:
            """Finds."""


def test_only_an_async_tool_can_have_a_timeout() -> None:
    with pytest.raises(TrypatchConfigError, match="Tool find has a timeout_ms, which only works for an async def"):

        @tool(timeout_ms=50)  # type: ignore[arg-type]
        def find() -> None:
            """Finds."""
