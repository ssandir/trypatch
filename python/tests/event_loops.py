"""Runs a test once with a sync function and once with an async one on asyncio and on Trio. `None` stands for the sync one."""

from collections.abc import Callable
from typing import Any

import anyio
import pytest

EVENT_LOOPS = pytest.mark.parametrize("event_loop", [None, "asyncio", "trio"], ids=["sync", "asyncio", "trio"])
ASYNC_EVENT_LOOPS = pytest.mark.parametrize("event_loop", ["asyncio", "trio"])


def decorate_failing_function(decorate: Callable[[Any], Any], event_loop: str | None) -> Callable[[], Any]:
    def fail(sku: str = "pen") -> int:
        raise ValueError("no price")

    async def fail_async(sku: str = "pen") -> int:
        raise ValueError("no price")

    function: Callable[[], Any] = decorate(fail if event_loop is None else fail_async)
    return function


def call_failing_function(decorate: Callable[[Any], Any], event_loop: str | None) -> Any:
    function = decorate_failing_function(decorate, event_loop)
    return function() if event_loop is None else anyio.run(function, backend=event_loop)
