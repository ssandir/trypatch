import inspect
import logging
from types import FunctionType

import httpx2

from .._core import DecoratedFunction
from ..errors import TrypatchConfigError
from ..failed_call.call import FailedCall
from ..failed_call.core_json import convert_to_core_json
from ..failed_call.source_code import read_source_code
from ..options.ai_investigation import AiInvestigation
from ..options.core_options import create_core_function
from ..options.custom_errors import prepare_custom_error
from .memory_storage import MemoryStorage
from .outcome import AppliedOutcome, OutcomeApplier
from .return_type import read_result_type
from .runtimes import AsyncRuntime, Runtime, SyncRuntime
from .steps import run_steps
from .tool_runner import ToolRunner

logger = logging.getLogger("trypatch")


class AiInvestigator:
    """Investigates the failed calls of one decorated function."""

    def __init__(self, function: FunctionType, options: AiInvestigation) -> None:
        self._function = function
        self._options = options
        self._is_async = inspect.iscoroutinefunction(function)
        self._runtime = _create_runtime(function, options, is_async=self._is_async)
        if not self._is_async:
            _reject_async_functions(function, options)
        self._memory_storage = MemoryStorage(options.memory, self._runtime)
        self._custom_errors = [prepare_custom_error(definition) for definition in options.custom_errors]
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
        core_function = create_core_function(self._options, result_type, self._custom_errors)
        return core_function, OutcomeApplier(self._options, self._runtime, result_type, self._custom_errors)

    async def investigate(self, failed_call: FailedCall) -> AppliedOutcome:
        core_function, outcome_applier = self.prepare_unless_done()
        core_json = convert_to_core_json(
            failed_call,
            function_kind="Python async function" if self._is_async else "Python function",
            source_code=self._source_code,
            has_memory=self._options.memory is not None,
        )
        investigation = core_function.start_investigation(core_json)
        tool_runner = ToolRunner(self._options, self._runtime, failed_call)
        return await run_steps(investigation, self._runtime, tool_runner, self._memory_storage, outcome_applier)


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


def _reject_async_functions(function: FunctionType, options: AiInvestigation) -> None:
    for tool in (*options.investigation_tools, *options.result_tools):
        if tool.is_async:
            raise TrypatchConfigError(f"{function.__qualname__} is a sync function, so tool {tool.name} can't be async")
    store = None if options.memory is None else options.memory.store
    if store is not None and (inspect.iscoroutinefunction(store.get) or inspect.iscoroutinefunction(store.set)):
        raise TrypatchConfigError(f"{function.__qualname__} is a sync function, so its memory store can't be async")


def _read_allowed_source_code(function: FunctionType, options: AiInvestigation) -> str | None:
    if not options.investigation_behavior.allow_function_source:
        return None
    source_code = read_source_code(function)
    if source_code is None:
        logger.warning("The AI won't see the code of %s, because Python can't find it", function.__qualname__)
    return source_code
