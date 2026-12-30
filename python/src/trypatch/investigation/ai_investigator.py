import dataclasses
import inspect
import logging
from collections.abc import Callable
from contextlib import AbstractAsyncContextManager, AbstractContextManager, nullcontext
from types import FunctionType
from typing import Any

import httpx2

from .._core import DecoratedFunction
from ..errors import TrypatchConfigError, TrypatchFatalError
from ..failed_call.call import FailedCall
from ..failed_call.core_json import convert_to_core_json
from ..failed_call.source_code import read_source_code
from ..options.ai_investigation import AiInvestigation, InvestigationBehavior
from ..options.checks import reject_async_functions
from ..options.core_options import create_core_function
from ..options.custom_errors import prepare_custom_error
from .memory_storage import MemoryStorage
from .outcome import OutcomeApplier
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
        _check_http_client(function, options, is_async=self._is_async)
        _check_limiter(function, options, is_async=self._is_async)
        if not self._is_async:
            reject_async_functions(function, _list_passed_functions(options))
        self.propagating_errors: tuple[type[Exception], ...] = (
            TrypatchFatalError,
            *[definition.error_class for definition in options.custom_errors if definition.propagate],
        )
        self._memory_storage = MemoryStorage(options.memory)
        self._custom_error_factories = [prepare_custom_error(definition) for definition in options.custom_errors]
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
        core_function = create_core_function(self._options, result_type, self._custom_error_factories)
        return core_function, OutcomeApplier(
            result_type, self._options.result_tools, self._custom_error_factories, self.propagating_errors
        )

    def create_runtime(self) -> Runtime:
        # `Any`, because `_check_http_client` checked that it fits the function, which type checkers can't see.
        http_client: Any = self._options.investigation_provider.http_client
        return AsyncRuntime(http_client) if self._is_async else SyncRuntime(http_client)

    async def investigate(self, failed_call: FailedCall, runtime: Runtime) -> object:
        """Returns what the caller gets, or raises."""
        core_function, outcome_applier = self.prepare_unless_done()
        behavior = self._options.investigation_behavior
        sanitized_call = _sanitize_arguments(failed_call, behavior)
        core_json = convert_to_core_json(
            sanitized_call,
            function_kind="Python async function" if self._is_async else "Python function",
            source_code=self._source_code,
            has_memory=self._options.memory is not None,
            user_prompt=behavior.prompt(sanitized_call) if callable(behavior.prompt) else behavior.prompt,
        )
        investigation = core_function.start_investigation(core_json)
        # Only when needed, because a sync function starts a thread for them.
        async with runtime.open_mcp_connections() if self._options.mcp_servers else nullcontext() as mcp_connections:
            tool_runner = ToolRunner(self._options, runtime, sanitized_call, mcp_connections)
            outcome = await run_steps(
                investigation, runtime, tool_runner, self._memory_storage, outcome_applier, self._options.limiter
            )
        if self._options.on_ai_investigation_end is not None:
            await runtime.call(self._options.on_ai_investigation_end, failed_call, outcome)
        if outcome.error is not None:
            # What a result tool's error came from says more than the original error.
            raise outcome.error from outcome.error.__cause__ or outcome.error.__context__ or failed_call.error
        logger.info(
            "Recovered a failed call of %s (source: %s): %s",
            failed_call.function_name,
            outcome.source,
            outcome.explanation,
        )
        return outcome.result


def _sanitize_arguments(failed_call: FailedCall, behavior: InvestigationBehavior) -> FailedCall:
    if behavior.sanitize_args is None:
        return failed_call
    # Another dict, because the callbacks get the original one.
    sanitized_arguments = behavior.sanitize_args(dict(failed_call.arguments))
    return dataclasses.replace(failed_call, arguments=sanitized_arguments)


def _check_http_client(function: FunctionType, options: AiInvestigation, *, is_async: bool) -> None:
    unusable_client = httpx2.Client if is_async else httpx2.AsyncClient
    if isinstance(options.investigation_provider.http_client, unusable_client):
        raise TrypatchConfigError(
            f"{function.__qualname__} is {'an async' if is_async else 'a sync'} function, so http_client has to be an "
            f"httpx2.{'AsyncClient' if is_async else 'Client'}"
        )


def _check_limiter(function: FunctionType, options: AiInvestigation, *, is_async: bool) -> None:
    usable_limiter = AbstractAsyncContextManager if is_async else AbstractContextManager
    if options.limiter is not None and not isinstance(options.limiter, usable_limiter):
        raise TrypatchConfigError(
            f"{function.__qualname__} is {'an async' if is_async else 'a sync'} function, so its limiter has to work with "
            f"`{'async with' if is_async else 'with'}`"
        )


def _list_passed_functions(options: AiInvestigation) -> dict[str, Callable[..., Any] | None]:
    store = None if options.memory is None else options.memory.store
    return {
        **{f"tool {tool.name}": tool.function for tool in (*options.investigation_tools, *options.result_tools)},
        **{f"connect of the MCP server {server.name}": server.connect for server in options.mcp_servers},
        "get of its memory store": None if store is None else store.get,
        "set of its memory store": None if store is None else store.set,
        "on_ai_investigation_end": options.on_ai_investigation_end,
    }


def _read_allowed_source_code(function: FunctionType, options: AiInvestigation) -> str | None:
    if not options.investigation_behavior.allow_function_source:
        return None
    source_code = read_source_code(function)
    if source_code is None:
        logger.warning("The AI won't see the code of %s, because Python can't find it", function.__qualname__)
    return source_code
