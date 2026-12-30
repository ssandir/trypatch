"""Checks of what the consumer passes, used when a function is decorated or a tool is defined."""

import inspect
from collections.abc import Callable
from types import FunctionType
from typing import Any

from ..errors import TrypatchConfigError


def check_timeout(timeout_ms: int | None, name_in_error: str) -> int | None:
    if timeout_ms is not None and timeout_ms <= 0:
        raise TrypatchConfigError(f"The timeout_ms of {name_in_error} has to be more than 0")
    return timeout_ms


def check_exception_class(error_class: object, option: str) -> None:
    if not (isinstance(error_class, type) and issubclass(error_class, Exception)):
        raise TrypatchConfigError(f"{option} takes exception classes, not {error_class!r}")


def reject_async_functions(sync_function: FunctionType, passed_functions: dict[str, Callable[..., Any] | None]) -> None:
    for name, passed_function in passed_functions.items():
        if inspect.iscoroutinefunction(passed_function):
            raise TrypatchConfigError(f"{sync_function.__qualname__} is a sync function, so {name} can't be async")
