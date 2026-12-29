import functools
import inspect
import logging
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from types import FunctionType
from typing import Any

from .errors import TrypatchConfigError, TrypatchFatalError, TrypatchLimitedError
from .failed_call.call import DeployContext, FailedCall, read_failed_call
from .investigation.ai_investigator import AiInvestigator
from .investigation.runtimes import AsyncRuntime, SyncRuntime, run_without_event_loop
from .options.ai_investigation import AiInvestigation
from .options.checks import check_timeout, reject_async_functions

logger = logging.getLogger("trypatch")


def trypatch[**Params, Returned](
    *,
    ai_investigation: AiInvestigation,
    on_investigation_start: Callable[[FailedCall], object] | None = None,
    timeout_ms: int | None = None,
    deploy_context: DeployContext | None = None,
) -> Callable[[Callable[Params, Returned]], Callable[Params, Returned]]:
    """Investigates what the decorated function raises, and returns the value the function should have returned. When there
    is none, the caller gets the original error.

    `on_investigation_start` is called before the investigation, for example to report the error. When it raises, there is
    no investigation.

    An investigation that takes longer than `timeout_ms`, its tools and `on_ai_investigation_end` included, ends with the
    original error. For a sync function, a running tool or callback has to return first."""

    # `Any`, because one wrapper is async and the other isn't, which the types above can't tell apart.
    def decorate(function: Any) -> Any:
        if isinstance(function, staticmethod | classmethod):
            return type(function)(decorate(function.__func__))
        _reject_what_cant_be_recovered(function)
        recoverer = CallRecoverer(function, ai_investigation, on_investigation_start, timeout_ms, deploy_context)
        return (
            _wrap_async(function, recoverer)
            if inspect.iscoroutinefunction(function)
            else _wrap_sync(function, recoverer)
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


def _wrap_sync(function: FunctionType, recoverer: "CallRecoverer") -> Callable[..., Any]:
    @functools.wraps(function)
    def call(*args: Any, **kwargs: Any) -> Any:
        recoverer.investigator.prepare_unless_done()
        start = CallStart.now()
        try:
            return function(*args, **kwargs)
        except Exception as error:
            recovered = run_without_event_loop(recoverer.recover(args, kwargs, error, start))
            if recovered is None:
                raise
            return recovered.value

    return call


def _wrap_async(function: FunctionType, recoverer: "CallRecoverer") -> Callable[..., Any]:
    @functools.wraps(function)
    async def call(*args: Any, **kwargs: Any) -> Any:
        recoverer.investigator.prepare_unless_done()
        start = CallStart.now()
        try:
            return await function(*args, **kwargs)
        except Exception as error:
            recovered = await recoverer.recover(args, kwargs, error, start)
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


class CallRecoverer:
    """Handles the failed calls of one decorated function."""

    def __init__(
        self,
        function: FunctionType,
        ai_investigation: AiInvestigation,
        on_investigation_start: Callable[[FailedCall], object] | None,
        timeout_ms: int | None,
        deploy_context: DeployContext | None,
    ) -> None:
        self._is_async = inspect.iscoroutinefunction(function)
        if not self._is_async:
            reject_async_functions(function, {"on_investigation_start": on_investigation_start})
        self.investigator = AiInvestigator(function, ai_investigation)
        self._function = function
        self._on_investigation_start = on_investigation_start
        self._timeout_ms = check_timeout(timeout_ms, function.__qualname__)
        self._deploy_context = deploy_context
        # `Any`, because `AiInvestigator` checked that it fits the function, which type checkers can't see.
        self._http_client: Any = ai_investigation.investigation_provider.http_client

    async def recover(
        self, args: tuple[object, ...], kwargs: dict[str, object], error: Exception, start: CallStart
    ) -> RecoveredValue | None:
        """`None` when the caller should get the original error. Raises the error that propagates."""
        duration_ms = round((time.monotonic() - start.monotonic_seconds) * 1000)
        runtime = AsyncRuntime(self._http_client) if self._is_async else SyncRuntime(self._http_client)
        try:
            failed_call = read_failed_call(
                self._function,
                args,
                kwargs,
                error=error,
                started_at=start.at,
                duration_ms=duration_ms,
                deploy_context=self._deploy_context,
            )
            if self._on_investigation_start is not None:
                await runtime.call(self._on_investigation_start, failed_call)
            async with runtime.limit_time(self._timeout_ms, "Investigation"):
                outcome = await self.investigator.investigate(failed_call, runtime)
        except TrypatchFatalError:
            raise
        except TrypatchLimitedError as limited_error:
            logger.warning(
                "Investigation of %s skipped, raising the original error: %s",
                self._function.__qualname__,
                limited_error,
            )
            return None
        except Exception as investigation_error:  # noqa: BLE001 - whatever goes wrong here, the caller gets the original error.
            self._log_failure(investigation_error)
            return None
        if outcome.error is not None and outcome.propagates:
            # What a result tool's error came from says more than the original error.
            raise outcome.error from outcome.error.__cause__ or outcome.error.__context__ or error
        if outcome.error is not None:
            self._log_failure(outcome.error)
            return None
        logger.info(
            "Recovered a failed call of %s (source: %s): %s",
            failed_call.function_name,
            outcome.source,
            outcome.explanation,
        )
        return RecoveredValue(outcome.result)

    def _log_failure(self, investigation_error: Exception) -> None:
        logger.error(
            "Investigation of %s failed, raising the original error",
            self._function.__qualname__,
            exc_info=investigation_error,
        )
