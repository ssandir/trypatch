import inspect
import logging
from types import FunctionType

import httpx2

from .._core import DecoratedFunction
from ..core_options import create_core_function
from ..errors import TrypatchConfigError
from ..failed_call.call import FailedCall
from ..failed_call.core_json import convert_to_core_json
from ..failed_call.source_code import read_source_code
from ..options import AiInvestigation
from ..return_type import read_result_type
from ..runtimes import AsyncRuntime, Runtime, SyncRuntime
from .outcome import AppliedOutcome, OutcomeApplier
from .steps import run_steps

logger = logging.getLogger("trypatch")


class AiInvestigator:
    """Investigates the failed calls of one decorated function."""

    def __init__(self, function: FunctionType, options: AiInvestigation) -> None:
        self._function = function
        self._options = options
        self._is_async = inspect.iscoroutinefunction(function)
        self._runtime = _create_runtime(function, options, is_async=self._is_async)
        self._source_code = _read_allowed_source_code(function, options)
        self._prepared: tuple[DecoratedFunction, OutcomeApplier] | None = None
        try:
            self._prepared = self._prepare()
        except NameError:
            pass  # `prepare_unless_done` tries again.

    def prepare_unless_done(self) -> tuple[DecoratedFunction, OutcomeApplier]:
        """Preparing fails while decorating when the return type isn't defined yet, such as a method's own class. So the
        first call tries again."""
        if self._prepared is None:
            try:
                self._prepared = self._prepare()
            except NameError as error:
                name = self._function.__qualname__
                message = f"The return type of {name} can't be read, so import it or set result_schema: {error}"
                raise TrypatchConfigError(message) from error
        return self._prepared

    def _prepare(self) -> tuple[DecoratedFunction, OutcomeApplier]:
        result_type = read_result_type(self._function, self._options.result_schema)
        return create_core_function(self._options, result_type), OutcomeApplier(result_type)

    async def investigate(self, failed_call: FailedCall) -> AppliedOutcome:
        core_function, outcome_applier = self.prepare_unless_done()
        core_json = convert_to_core_json(
            failed_call,
            function_kind="Python async function" if self._is_async else "Python function",
            source_code=self._source_code,
        )
        return await run_steps(core_function.start_investigation(core_json), self._runtime, outcome_applier)


def _create_runtime(function: FunctionType, options: AiInvestigation, *, is_async: bool) -> Runtime:
    http_client = options.investigation_provider.http_client
    if is_async and not isinstance(http_client, httpx2.Client):
        return AsyncRuntime(http_client)
    if not is_async and not isinstance(http_client, httpx2.AsyncClient):
        return SyncRuntime(http_client)
    raise TrypatchConfigError(
        f"{function.__qualname__} is {'an async' if is_async else 'a sync'} function, so http_client has to be an "
        f"httpx2.{'AsyncClient' if is_async else 'Client'}"
    )


def _read_allowed_source_code(function: FunctionType, options: AiInvestigation) -> str | None:
    if not options.investigation_behavior.allow_function_source:
        return None
    source_code = read_source_code(function)
    if source_code is None:
        logger.warning("The AI won't see the code of %s, because Python can't find it", function.__qualname__)
    return source_code
