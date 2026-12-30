"""Checks of what the consumer passes, used when a function is decorated or a tool is defined."""

import inspect
from collections.abc import Callable
from types import FunctionType
from typing import Any

from ..errors import TrypatchConfigError


def check_timeout(timeout_ms: int | None, limited: str) -> int | None:
    if timeout_ms is not None and timeout_ms <= 0:
        raise TrypatchConfigError(f"The timeout_ms of {limited} has to be more than 0")
    return timeout_ms


def reject_async_functions(sync_function: FunctionType, passed_functions: dict[str, Callable[..., Any] | None]) -> None:
    for name, passed_function in passed_functions.items():
        if inspect.iscoroutinefunction(passed_function):
            raise TrypatchConfigError(f"{sync_function.__qualname__} is a sync function, so {name} can't be async")
