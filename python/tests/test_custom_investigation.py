import logging
import threading
import time
from collections.abc import Callable
from typing import Any

import anyio
import anyio.lowlevel
import pytest

from trypatch import (
    AiInvestigation,
    Claude,
    CustomInvestigation,
    FailedCall,
    InvestigationLimiter,
    TrypatchConfigError,
    TrypatchFatalError,
    trypatch,
)

EVENT_LOOPS = pytest.mark.parametrize("event_loop", [None, "asyncio", "trio"], ids=["sync", "asyncio", "trio"])


class OutOfStock(Exception): ...


def get_price(
    event_loop: str | None,
    investigate: Callable[[FailedCall], object],
    *,
    custom_errors: tuple[type[Exception], ...] = (),
    timeout_ms: int | None = None,
) -> int:
    decorate = trypatch(
        custom_investigation=CustomInvestigation(investigate=investigate, custom_errors=custom_errors),
        timeout_ms=timeout_ms,
    )

    def fail(sku: str) -> int:
        raise ValueError("no price")

    async def fail_async(sku: str) -> int:
        raise ValueError("no price")

    if event_loop is None:
        return decorate(fail)("pen")
    return anyio.run(decorate(fail_async), "pen", backend=event_loop)


def raise_error(error: Exception) -> Callable[[FailedCall], object]:
    def investigate(_failed_call: FailedCall) -> object:
        raise error

    return investigate


@EVENT_LOOPS
def test_the_caller_gets_what_it_returns(event_loop: str | None) -> None:
    failed_calls: list[FailedCall] = []

    def investigate(failed_call: FailedCall) -> int:
        failed_calls.append(failed_call)
        return 5

    assert get_price(event_loop, investigate) == 5
    [failed_call] = failed_calls
    assert (str(failed_call.error), failed_call.arguments) == ("no price", {"sku": "pen"})


@pytest.mark.parametrize("event_loop", ["asyncio", "trio"])
def test_an_async_function_can_investigate_in_its_event_loop(event_loop: str) -> None:
    threads: list[threading.Thread] = []

    async def investigate(_failed_call: FailedCall) -> int:
        await anyio.lowlevel.checkpoint()
        threads.append(threading.current_thread())
        return 5

    assert get_price(event_loop, investigate) == 5
    assert threads == [threading.current_thread()]


@EVENT_LOOPS
@pytest.mark.parametrize(
    "error", [OutOfStock("pen"), TrypatchFatalError("pen")], ids=lambda error: type(error).__name__
)
def test_the_caller_gets_custom_and_fatal_errors(event_loop: str | None, error: Exception) -> None:
    with pytest.raises(type(error)) as raised:
        get_price(event_loop, raise_error(error), custom_errors=(OutOfStock,))
    assert raised.value is error
    assert str(raised.value.__context__) == "no price"


@EVENT_LOOPS
def test_the_caller_gets_the_original_error_for_any_other(
    event_loop: str | None, caplog: pytest.LogCaptureFixture
) -> None:
    with pytest.raises(ValueError, match="no price"):
        get_price(event_loop, raise_error(KeyError("cache is down")), custom_errors=(OutOfStock,))
    [record] = [record for record in caplog.records if record.name == "trypatch"]
    assert record.levelno == logging.ERROR
    assert "cache is down" in caplog.text


def test_can_use_a_limiter_itself(caplog: pytest.LogCaptureFixture) -> None:
    limiter = InvestigationLimiter(max_per_minute=1, wait_for_free_slot=False)

    def investigate(_failed_call: FailedCall) -> int:
        with limiter:
            return 5

    assert get_price(None, investigate) == 5
    with pytest.raises(ValueError, match="no price"):
        get_price(None, investigate)
    assert "skipped, raising the original error: No free limiter slot, max_per_minute of 1" in caplog.text


@EVENT_LOOPS
def test_the_timeout_ends_it(event_loop: str | None, caplog: pytest.LogCaptureFixture) -> None:
    def investigate(_failed_call: FailedCall) -> int:
        time.sleep(0.2)
        return 5

    with pytest.raises(ValueError, match="no price"):
        get_price(event_loop, investigate, timeout_ms=50)
    assert "Investigation timed out after 50 ms" in caplog.text


def test_needs_no_return_annotation() -> None:
    @trypatch(custom_investigation=CustomInvestigation(investigate=lambda failed_call: failed_call.arguments["sku"]))
    def get_tags(sku):  # type: ignore[no-untyped-def]
        raise ValueError

    assert get_tags("pen") == "pen"


def test_rejects_an_async_investigate_for_a_sync_function() -> None:
    async def investigate(_failed_call: FailedCall) -> int:
        return 5

    with pytest.raises(
        TrypatchConfigError, match="is a sync function, so investigate of its custom_investigation can't"
    ):
        get_price(None, investigate)


def test_needs_either_an_ai_or_a_custom_investigation() -> None:
    both: dict[str, Any] = {
        "ai_investigation": AiInvestigation(investigation_provider=Claude(api_key="key")),
        "custom_investigation": CustomInvestigation(investigate=lambda _failed_call: 5),
    }
    with pytest.raises(TrypatchConfigError, match="either ai_investigation or custom_investigation"):
        trypatch()  # type: ignore[call-overload]
    with pytest.raises(TrypatchConfigError, match="either ai_investigation or custom_investigation"):
        trypatch(**both)


def test_rejects_custom_errors_that_arent_exception_classes() -> None:
    with pytest.raises(
        TrypatchConfigError, match="custom_errors of CustomInvestigation takes exception classes, not OutOfStock"
    ):
        CustomInvestigation(investigate=lambda _failed_call: 5, custom_errors=[OutOfStock("pen")])  # type: ignore[list-item]
