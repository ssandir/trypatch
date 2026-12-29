import inspect
import logging
from types import FunctionType

from ..errors import TrypatchFatalError
from ..failed_call.call import FailedCall
from ..options.checks import reject_async_functions
from ..options.custom_investigation import CustomInvestigation
from .runtimes import AsyncRuntime, Runtime, SyncRuntime

logger = logging.getLogger("trypatch")


class CustomInvestigator:
    """Investigates the failed calls of one decorated function with the consumer's own function. The decorator uses it in the
    same way as `AiInvestigator`."""

    def __init__(self, function: FunctionType, options: CustomInvestigation) -> None:
        self._is_async = inspect.iscoroutinefunction(function)
        if not self._is_async:
            reject_async_functions(function, {"investigate of its custom_investigation": options.investigate})
        self._investigate = options.investigate
        self.propagating_errors: tuple[type[Exception], ...] = (TrypatchFatalError, *options.custom_errors)

    def prepare_unless_done(self) -> None: ...

    def create_runtime(self) -> Runtime:
        return AsyncRuntime(None) if self._is_async else SyncRuntime(None)

    async def investigate(self, failed_call: FailedCall, runtime: Runtime) -> object:
        """Returns what the caller gets, or raises."""
        result: object = await runtime.call(self._investigate, failed_call)
        logger.info("Recovered a failed call of %s by its custom investigation", failed_call.function_name)
        return result
