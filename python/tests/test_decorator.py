import asyncio
import datetime
import json
import logging
import threading
from collections.abc import AsyncIterator, Iterator
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

import anyio
import httpx2
import pytest
from scripted_provider import WRITE_ANSWER, ScriptedProvider, write_answer

from trypatch import AiInvestigation, Claude, InvestigationBehavior, TrypatchConfigError, trypatch


def investigate(provider: ScriptedProvider, *, is_async: bool = False, **options: Any) -> AiInvestigation:
    return AiInvestigation(investigation_provider=provider.create_options(is_async=is_async), **options)


def answer_with(*results: object) -> ScriptedProvider:
    return ScriptedProvider("claude", [write_answer({"type": "result", "result": result}) for result in results])


def test_recovers_every_kind_of_method() -> None:
    provider = answer_with(1, 2, 3)
    ai_investigation = investigate(provider)

    class Prices:
        @trypatch(ai_investigation=ai_investigation)
        def get(self, sku: str) -> int:
            raise ValueError

        @classmethod
        @trypatch(ai_investigation=ai_investigation)
        def load(cls) -> int:
            raise ValueError

        @trypatch(ai_investigation=ai_investigation)
        @staticmethod
        def convert(amount: int) -> int:
            raise ValueError

    assert (Prices().get("abc"), Prices.load(), Prices.convert(5)) == (1, 2, 3)
    assert "Python function: Prices.get\\n" in provider.requests[0]


def test_leaves_successful_calls_and_the_functions_description_alone() -> None:
    provider = answer_with()

    @trypatch(ai_investigation=investigate(provider))
    def get_price(sku: str) -> int:
        """The price in cents."""
        return 5

    assert get_price("abc") == 5
    assert (get_price.__name__, get_price.__doc__) == ("get_price", "The price in cents.")
    assert provider.requests == []


def test_converts_the_result_to_the_return_type() -> None:
    @trypatch(ai_investigation=investigate(answer_with(["2026-12-28", 5])))
    def get_offer() -> tuple[datetime.date, int]:
        raise ValueError

    assert get_offer() == (datetime.date(2026, 12, 28), 5)


def test_uses_the_result_schema_instead_of_the_return_type() -> None:
    @trypatch(ai_investigation=investigate(answer_with(["a"]), result_schema=set[str]))
    def get_tags():  # type: ignore[no-untyped-def]
        raise ValueError

    assert get_tags() == {"a"}


def test_never_asks_for_the_result_of_a_function_that_returns_nothing() -> None:
    provider = ScriptedProvider("claude", [write_answer({"type": "cannotDetermine", "reason": "no data"})])

    @trypatch(ai_investigation=investigate(provider))
    def save() -> None:
        raise ValueError

    with pytest.raises(ValueError):
        save()
    request = json.loads(provider.requests[0])
    outcomes = json.dumps(request["output_config"])
    assert "cannotDetermine" in outcomes
    assert '"result"' not in outcomes


def test_sends_the_functions_code_only_when_allowed() -> None:
    for behavior in [InvestigationBehavior(), InvestigationBehavior(allow_function_source=True)]:
        provider = answer_with(1)

        @trypatch(ai_investigation=investigate(provider, investigation_behavior=behavior))
        def get_price() -> int:
            raise ValueError

        get_price()
        assert ("raise ValueError" in provider.requests[0]) == behavior.allow_function_source


def test_works_in_a_running_event_loop() -> None:
    @trypatch(ai_investigation=investigate(answer_with(1)))
    def get_price() -> int:
        raise ValueError

    async def call_sync_function() -> int:
        return get_price()

    assert asyncio.run(call_sync_function()) == 1


def test_doesnt_investigate_a_cancelled_call() -> None:
    provider = answer_with()

    @trypatch(ai_investigation=investigate(provider, is_async=True))
    async def get_price() -> int:
        raise asyncio.CancelledError

    async def call_and_expect_cancellation() -> None:
        with pytest.raises(asyncio.CancelledError):
            await get_price()

    asyncio.run(call_and_expect_cancellation())
    assert provider.requests == []


def test_raises_the_original_error_when_the_provider_cant_be_reached(
    caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    def refuse(request: httpx2.Request) -> httpx2.Response:
        raise httpx2.ConnectError("connection refused")

    monkeypatch.setattr("time.sleep", lambda _seconds: None)
    http_client = httpx2.Client(transport=httpx2.MockTransport(refuse))

    @trypatch(ai_investigation=AiInvestigation(investigation_provider=Claude(api_key="key", http_client=http_client)))
    def get_price() -> int:
        raise ValueError("no price")

    with pytest.raises(ValueError, match="no price"):
        get_price()
    assert "connection refused" in caplog.text


@pytest.fixture
def claude_url() -> Iterator[str]:
    class ClaudeHandler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.rfile.read(int(self.headers["Content-Length"]))
            body = json.dumps(WRITE_ANSWER["claude"](write_answer({"type": "result", "result": 1}))).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None: ...

    with HTTPServer(("127.0.0.1", 0), ClaudeHandler) as server:
        threading.Thread(target=server.serve_forever).start()
        yield f"http://127.0.0.1:{server.server_port}"
        server.shutdown()


def test_needs_no_http_client(claude_url: str, caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger="trypatch")
    ai_investigation = AiInvestigation(investigation_provider=Claude(api_key="key", base_url=claude_url))

    @trypatch(ai_investigation=ai_investigation)
    def get_price() -> int:
        raise ValueError

    @trypatch(ai_investigation=ai_investigation)
    async def get_price_async() -> int:
        raise ValueError

    assert get_price() == 1
    assert [anyio.run(get_price_async, backend=event_loop) for event_loop in ("asyncio", "trio")] == [1, 1]
    assert "because" in caplog.text


def test_reads_a_return_type_defined_after_the_function() -> None:
    ai_investigation = investigate(answer_with({"cents": 5}))

    @trypatch(ai_investigation=ai_investigation)
    def get_price() -> "PriceDefinedLater":
        raise ValueError

    class PriceDefinedLater(dict[str, int]): ...

    with pytest.raises(TrypatchConfigError, match="'PriceDefinedLater' is not defined"):
        get_price()
    globals()["PriceDefinedLater"] = dict[str, int]
    try:
        assert get_price() == {"cents": 5}
    finally:
        del globals()["PriceDefinedLater"]


@pytest.mark.parametrize("option", ["prompt", "sanitize_args"])
def test_rejects_an_async_function_that_prepares_the_prompt(option: str) -> None:
    async def prepare(value: Any) -> Any:
        return value

    options: dict[str, Any] = {option: prepare}
    with pytest.raises(TrypatchConfigError, match=f"The {option} of InvestigationBehavior can't be async"):
        InvestigationBehavior(**options)


def test_rejects_what_it_cant_recover() -> None:
    sync_options = investigate(answer_with())

    def without_return_type():  # type: ignore[no-untyped-def]
        ...

    def with_unknown_type() -> threading.Thread:
        raise ValueError

    def generate() -> Iterator[int]:
        yield 1

    async def generate_async() -> AsyncIterator[int]:
        yield 1

    async def with_sync_client() -> int:
        raise ValueError

    functions: list[tuple[Any, str]] = [
        (without_return_type, "needs a return annotation or result_schema"),
        (with_unknown_type, "can't be described to the AI"),
        (generate, "can't decorate the generator"),
        (generate_async, "can't decorate the generator"),
        (with_sync_client, "http_client has to be an httpx2.AsyncClient"),
        (dict, "not a type"),
    ]
    for function, message in functions:
        with pytest.raises(TrypatchConfigError, match=message):
            trypatch(ai_investigation=sync_options)(function)

    def get_price() -> int:
        raise ValueError

    invalid_key = AiInvestigation(investigation_provider=Claude(api_key="key\n"))
    with pytest.raises(TrypatchConfigError, match="Invalid provider options"):
        trypatch(ai_investigation=invalid_key)(get_price)
