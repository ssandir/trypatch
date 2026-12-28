import functools
import inspect
import logging
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from types import FunctionType
from typing import Any

from .errors import TrypatchConfigError
from .failed_call.call import read_failed_call
from .investigation.ai_investigator import AiInvestigator
from .investigation.runtimes import run_without_event_loop
from .options.ai_investigation import AiInvestigation

logger = logging.getLogger("trypatch")


def trypatch[**Params, Returned](
    *, ai_investigation: AiInvestigation
) -> Callable[[Callable[Params, Returned]], Callable[Params, Returned]]:
    """Investigates what the decorated function raises, and returns the value the function should have returned. When there
    is none, the caller gets the original error."""

    # `Any`, because one wrapper is async and the other isn't, which the types above can't tell apart.
    def decorate(function: Any) -> Any:
        if isinstance(function, staticmethod | classmethod):
            return type(function)(decorate(function.__func__))
        _reject_what_cant_be_recovered(function)
        investigator = AiInvestigator(function, ai_investigation)
        return (
            _wrap_async(function, investigator)
            if inspect.iscoroutinefunction(function)
            else _wrap_sync(function, investigator)
        )

    return decorate


def _reject_what_cant_be_recovered(function: object) -> None:
    if not isinstance(function, FunctionType):
        raise TrypatchConfigError(f"trypatch can only decorate functions and methods, not a {type(function).__name__}")
    if inspect.isgeneratorfunction(function) or inspect.isasyncgenfunction(function):
        raise TrypatchConfigError(
            f"trypatch can't decorate the generator {function.__qualname__}, because its caller may already have used some "
            "of its values when it fails"
        )


def _wrap_sync(function: FunctionType, investigator: AiInvestigator) -> Callable[..., Any]:
    @functools.wraps(function)
    def call(*args: Any, **kwargs: Any) -> Any:
        investigator.prepare_unless_done()
        start = CallStart.now()
        try:
            return function(*args, **kwargs)
        except Exception as error:
            recovered = run_without_event_loop(_recover(function, investigator, args, kwargs, error, start))
            if recovered is None:
                raise
            return recovered.value

    return call


def _wrap_async(function: FunctionType, investigator: AiInvestigator) -> Callable[..., Any]:
    @functools.wraps(function)
    async def call(*args: Any, **kwargs: Any) -> Any:
        investigator.prepare_unless_done()
        start = CallStart.now()
        try:
            return await function(*args, **kwargs)
        except Exception as error:
            recovered = await _recover(function, investigator, args, kwargs, error, start)
            if recovered is None:
                raise
            return recovered.value

    return call


@dataclass(frozen=True)
class CallStart:
    at: datetime
    monotonic_seconds: float

    @staticmethod
    def now() -> "CallStart":
        return CallStart(datetime.now(UTC), time.monotonic())


@dataclass(frozen=True)
class RecoveredValue:
    value: object


async def _recover(
    function: FunctionType,
    investigator: AiInvestigator,
    args: tuple[object, ...],
    kwargs: dict[str, object],
    error: Exception,
    start: CallStart,
) -> RecoveredValue | None:
    """`None` when the caller should get the original error. Raises the error that propagates."""
    duration_ms = round((time.monotonic() - start.monotonic_seconds) * 1000)
    try:
        failed_call = read_failed_call(
            function, args, kwargs, error=error, started_at=start.at, duration_ms=duration_ms
        )
        outcome = await investigator.investigate(failed_call)
    except Exception as investigation_error:  # noqa: BLE001 - whatever goes wrong here, the caller gets the original error.
        _log_failure(function, investigation_error)
        return None
    if outcome.error is not None and outcome.propagates:
        # What a result tool's error came from says more than the original error.
        raise outcome.error from outcome.error.__cause__ or outcome.error.__context__ or error
    if outcome.error is not None:
        _log_failure(function, outcome.error)
        return None
    logger.info(
        "Recovered a failed call of %s (source: %s): %s", failed_call.function_name, outcome.source, outcome.explanation
    )
    return RecoveredValue(outcome.value)


def _log_failure(function: FunctionType, investigation_error: Exception) -> None:
    logger.error(
        "Investigation of %s failed, raising the original error", function.__qualname__, exc_info=investigation_error
    )
