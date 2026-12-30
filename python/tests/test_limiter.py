import json
import logging
import random
import threading
import time
from collections.abc import Callable
from contextlib import AbstractAsyncContextManager, AbstractContextManager
from typing import Any

import anyio
import anyio.lowlevel
import httpx2
import pytest
from scripted_provider import ScriptedProvider, ToolCalls, write_answer

from trypatch import (
    AiInvestigation,
    InvestigationLimiter,
    ResolvedOutcome,
    TrypatchConfigError,
    TrypatchLimitedError,
    tool,
    trypatch,
)
from trypatch.investigation import investigation_limiter

FIVE = write_answer({"type": "result", "result": 5})
EVENT_LOOPS = pytest.mark.parametrize("event_loop", [None, "asyncio", "trio"], ids=["sync", "asyncio", "trio"])
ASYNC_EVENT_LOOPS = pytest.mark.parametrize("event_loop", ["asyncio", "trio"])


def enter(limiter: InvestigationLimiter, event_loop: str | None, work: Callable[[], object] = lambda: None) -> None:
    async def enter_async() -> None:
        async with limiter:
            work()

    if event_loop is None:
        with limiter:
            work()
    else:
        anyio.run(enter_async, backend=event_loop)


def get_price(event_loop: str | None, *, timeout_ms: int | None = None, **options: Any) -> int:
    decorate = trypatch(ai_investigation=AiInvestigation(**options), timeout_ms=timeout_ms)

    def fail() -> int:
        raise ValueError("no price")

    async def fail_async() -> int:
        raise ValueError("no price")

    return decorate(fail)() if event_loop is None else anyio.run(decorate(fail_async), backend=event_loop)


class QuotaInTest:
    """Stands in for a consumer's own limiter that asks another service."""

    def __init__(self) -> None:
        self.events: list[str] = []

    async def __aenter__(self) -> None:
        await anyio.lowlevel.checkpoint()
        self.events.append("taken")

    async def __aexit__(self, *_error: object) -> None:
        await anyio.lowlevel.checkpoint()
        self.events.append("given back")


def test_threads_and_event_loops_share_a_limit() -> None:
    limiter = InvestigationLimiter(max_concurrent=3, max_wait_ms=20_000)
    lock = threading.Lock()
    running: list[int] = []
    most_running = 0
    cancelled = 0

    def start() -> None:
        nonlocal most_running
        with lock:
            running.append(1)
            most_running = max(most_running, len(running))

    def enter_often() -> None:
        for _ in range(20):
            with limiter:
                start()
                time.sleep(random.random() / 500)
                running.pop()

    async def enter_and_cancel_often(may_cancel: bool) -> None:
        nonlocal cancelled
        for _ in range(5):
            with anyio.move_on_after(random.random() / 50 if may_cancel else None) as time_limit:
                async with limiter:
                    start()
                    try:
                        await anyio.sleep(random.random() / 500)
                    finally:
                        running.pop()
            with lock:
                cancelled += time_limit.cancelled_caught

    async def run_tasks() -> None:
        async with anyio.create_task_group() as task_group:
            for number in range(20):
                task_group.start_soon(enter_and_cancel_often, number % 2 == 0)

    threads = [threading.Thread(target=enter_often, daemon=True) for _ in range(4)] + [
        threading.Thread(target=anyio.run, args=(run_tasks,), kwargs={"backend": event_loop}, daemon=True)
        for event_loop in ("asyncio", "asyncio", "trio", "trio")
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(30)
        assert not thread.is_alive()
    assert most_running == 3
    assert cancelled > 0
    # Every slot is free again.
    with limiter, limiter, limiter:
        pass


def test_calls_that_start_together_arent_skipped_while_slots_are_free() -> None:
    limiter = InvestigationLimiter(max_concurrent=4, wait_for_free_slot=False)
    errors: list[Exception] = []

    def enter_often() -> None:
        for _ in range(3_000):
            try:
                with limiter:
                    pass
            except TrypatchLimitedError as error:
                errors.append(error)

    threads = [threading.Thread(target=enter_often) for _ in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert errors == []


def test_calls_that_start_together_dont_exceed_the_limit_per_minute(monkeypatch: pytest.MonkeyPatch) -> None:
    read_clock = time.monotonic

    def read_clock_slowly() -> float:
        # Lets the other threads run between the limiter's check and its count.
        time.sleep(0.005)
        return read_clock()

    limiter = InvestigationLimiter(max_per_minute=2, wait_for_free_slot=False)
    monkeypatch.setattr(time, "monotonic", read_clock_slowly)
    starts: list[str] = []

    def enter_once() -> None:
        try:
            with limiter:
                starts.append("started")
        except TrypatchLimitedError:
            pass

    threads = [threading.Thread(target=enter_once) for _ in range(6)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert len(starts) == 2


@ASYNC_EVENT_LOOPS
def test_calls_wait_in_order(event_loop: str) -> None:
    limiter = InvestigationLimiter(max_concurrent=1)
    started: list[int] = []

    async def start(number: int) -> None:
        async with limiter:
            started.append(number)
            await anyio.sleep(0.01)

    async def start_all() -> None:
        async with anyio.create_task_group() as task_group:
            for number in range(5):
                task_group.start_soon(start, number)
                await anyio.sleep(0.002)

    anyio.run(start_all, backend=event_loop)
    assert started == [0, 1, 2, 3, 4]


@EVENT_LOOPS
def test_waits_until_the_oldest_start_is_a_minute_ago(event_loop: str | None, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(investigation_limiter, "WINDOW_SECONDS", 0.3)
    limiter = InvestigationLimiter(max_per_minute=2, max_wait_ms=5_000)
    starts: list[float] = []
    for _ in range(5):
        enter(limiter, event_loop, lambda: starts.append(time.monotonic()))
    # A little less than 0.3, because a wait can end slightly early on Windows.
    assert [starts[index + 2] - starts[index] > 0.25 for index in range(3)] == [True] * 3
    assert starts[4] - starts[0] < 1.5


@EVENT_LOOPS
@pytest.mark.parametrize("limit", ["max_concurrent", "max_per_minute"])
def test_skips_at_once_when_it_may_not_wait(event_loop: str | None, limit: str) -> None:
    limits: dict[str, Any] = {limit: 1}
    limiter = InvestigationLimiter(wait_for_free_slot=False, **limits)
    with limiter:
        started = time.monotonic()
        with pytest.raises(TrypatchLimitedError, match=f"No free limiter slot, {limit} of 1 reached"):
            enter(limiter, event_loop)
        assert time.monotonic() - started < 0.5


@EVENT_LOOPS
def test_gives_up_after_the_longest_wait(event_loop: str | None) -> None:
    limiter = InvestigationLimiter(max_concurrent=1, max_wait_ms=100)
    with limiter:
        started = time.monotonic()
        with pytest.raises(TrypatchLimitedError, match="No free limiter slot within 100 ms"):
            enter(limiter, event_loop)
        # A little less than 0.1, because a wait can end slightly early on Windows.
        assert 0.05 < time.monotonic() - started < 1


@EVENT_LOOPS
def test_gives_up_at_once_when_no_start_is_allowed_in_time(event_loop: str | None) -> None:
    limiter = InvestigationLimiter(max_per_minute=1, max_wait_ms=5_000)
    enter(limiter, event_loop)
    started = time.monotonic()
    with pytest.raises(TrypatchLimitedError, match="No free limiter slot within 5000 ms"):
        enter(limiter, event_loop)
    assert time.monotonic() - started < 1


@EVENT_LOOPS
def test_a_skipped_start_leaves_the_slot_free(event_loop: str | None, monkeypatch: pytest.MonkeyPatch) -> None:
    limiter = InvestigationLimiter(max_concurrent=1, max_per_minute=1, wait_for_free_slot=False)
    enter(limiter, event_loop)
    with pytest.raises(TrypatchLimitedError, match="max_per_minute of 1"):
        enter(limiter, event_loop)
    monkeypatch.setattr(investigation_limiter, "WINDOW_SECONDS", 0)
    enter(limiter, event_loop)


@EVENT_LOOPS
def test_a_call_without_a_slot_is_skipped(event_loop: str | None, caplog: pytest.LogCaptureFixture) -> None:
    provider = ScriptedProvider("claude", [FIVE])
    outcomes: list[ResolvedOutcome] = []
    limiter = InvestigationLimiter(max_concurrent=1, wait_for_free_slot=False)
    options: dict[str, Any] = {
        "investigation_provider": provider.create_options(is_async=event_loop is not None),
        "limiter": limiter,
        "on_ai_investigation_end": lambda _failed_call, outcome: outcomes.append(outcome),
    }
    with limiter, pytest.raises(ValueError, match="no price"):
        get_price(event_loop, **options)
    [record] = [record for record in caplog.records if record.name == "trypatch"]
    assert record.levelno == logging.WARNING
    assert "skipped, raising the original error: No free limiter slot, max_concurrent of 1" in record.getMessage()
    assert (provider.requests, outcomes) == ([], [])
    assert get_price(event_loop, **options) == 5


@EVENT_LOOPS
def test_holds_the_slot_only_while_the_ai_answers(event_loop: str | None) -> None:
    limiter = InvestigationLimiter(max_concurrent=1, wait_for_free_slot=False)
    has_slot: dict[str, bool] = {}

    def check_slot(name: str) -> None:
        try:
            with limiter:
                has_slot[name] = False
        except TrypatchLimitedError:
            has_slot[name] = True

    @tool
    def find() -> None:
        """Finds."""
        check_slot("find")

    @tool
    def list_price() -> int:
        """Lists the price."""
        check_slot("list_price")
        return 7

    calls: ToolCalls = [{"name": "find", "input": {}}]
    list_price_answer = write_answer({"type": "resultTool", "toolName": "list_price", "input": {}})
    provider = ScriptedProvider("claude", [calls, list_price_answer])
    price = get_price(
        event_loop,
        investigation_provider=provider.create_options(is_async=event_loop is not None),
        limiter=limiter,
        investigation_tools=[find],
        result_tools=[list_price],
    )
    assert price == 7
    assert has_slot == {"find": True, "list_price": False}


@EVENT_LOOPS
def test_a_failed_investigation_gives_its_slot_back(event_loop: str | None) -> None:
    provider = ScriptedProvider("claude", [httpx2.Response(400, text=json.dumps({"error": "bad"})), FIVE])
    options: dict[str, Any] = {
        "investigation_provider": provider.create_options(is_async=event_loop is not None),
        "limiter": InvestigationLimiter(max_concurrent=1, wait_for_free_slot=False),
    }
    with pytest.raises(ValueError, match="no price"):
        get_price(event_loop, **options)
    assert get_price(event_loop, **options) == 5


@EVENT_LOOPS
def test_the_investigations_timeout_ends_the_wait(event_loop: str | None, caplog: pytest.LogCaptureFixture) -> None:
    provider = ScriptedProvider("claude", [])
    limiter = InvestigationLimiter(max_concurrent=1)
    with limiter, pytest.raises(ValueError, match="no price"):
        get_price(
            event_loop,
            timeout_ms=200,
            investigation_provider=provider.create_options(is_async=event_loop is not None),
            limiter=limiter,
        )
    assert "TrypatchTimeoutError: Investigation timed out after 200 ms" in caplog.text
    assert provider.requests == []


@ASYNC_EVENT_LOOPS
def test_a_consumers_limiter_gets_its_slot_back_after_a_timeout(event_loop: str) -> None:
    @tool
    async def find() -> None:
        """Finds."""
        await anyio.sleep(30)

    calls: ToolCalls = [{"name": "find", "input": {}}]
    quota = QuotaInTest()
    with pytest.raises(ValueError, match="no price"):
        get_price(
            event_loop,
            timeout_ms=300,
            investigation_provider=ScriptedProvider("claude", [calls]).create_options(is_async=True),
            limiter=quota,
            investigation_tools=[find],
            # Its search patterns take a while to compile on first use, which would use up the short timeout.
            redact_config=False,
        )
    assert quota.events == ["taken", "given back"]


def test_a_sync_function_can_have_any_context_manager_as_its_limiter() -> None:
    semaphore = threading.Semaphore(1)
    provider = ScriptedProvider("claude", [FIVE, FIVE])
    options: dict[str, Any] = {
        "investigation_provider": provider.create_options(is_async=False),
        "limiter": semaphore,
    }
    assert [get_price(None, **options), get_price(None, **options)] == [5, 5]
    assert semaphore.acquire(blocking=False)


@pytest.mark.parametrize(
    ("event_loop", "limiter", "message"),
    [(None, QuotaInTest(), "a sync function.*`with`"), ("asyncio", threading.Semaphore(1), "an async.*`async with`")],
    ids=["sync", "async"],
)
def test_rejects_a_limiter_the_function_cant_enter(
    event_loop: str | None, limiter: AbstractContextManager[object] | AbstractAsyncContextManager[object], message: str
) -> None:
    provider = ScriptedProvider("claude", [])
    with pytest.raises(TrypatchConfigError, match=message):
        get_price(
            event_loop,
            investigation_provider=provider.create_options(is_async=event_loop is not None),
            limiter=limiter,
        )


@pytest.mark.parametrize(
    "limits",
    [
        {},
        {"max_concurrent": 0},
        {"max_per_minute": 1.5},
        {"max_concurrent": 2, "max_per_minute": -1},
        {"max_concurrent": 1, "max_wait_ms": 0},
        {"max_concurrent": 1, "max_wait_ms": 1_000, "wait_for_free_slot": False},
    ],
    ids=str,
)
def test_rejects_limits_that_cant_work(limits: dict[str, Any]) -> None:
    with pytest.raises(TrypatchConfigError):
        InvestigationLimiter(**limits)
