"""How an investigation waits: it blocks the thread for a sync function, and awaits for an async one."""

import asyncio
import inspect
import time
from collections.abc import Callable, Coroutine, Sequence
from dataclasses import dataclass
from types import FunctionType
from typing import Any, Protocol

import httpx2

from ..errors import TrypatchConfigError


@dataclass(frozen=True)
class HttpRequest:
    method: str
    url: str
    headers: list[tuple[str, str]]
    body: str


class Runtime(Protocol):
    async def send_http_request(self, request: HttpRequest) -> httpx2.Response: ...

    async def wait(self, milliseconds: int) -> None: ...

    async def call(self, function: Callable[..., Any], /, *args: Any, **kwargs: Any) -> Any:
        """Calls a function of the consumer."""

    async def run_all[Returned](self, coroutines: Sequence[Coroutine[Any, Any, Returned]]) -> list[Returned]: ...


class SyncRuntime:
    """Its methods are `async` so that investigations are written only once, but they never suspend."""

    def __init__(self, http_client: httpx2.Client | None) -> None:
        self._http_client = http_client

    async def send_http_request(self, request: HttpRequest) -> httpx2.Response:
        if self._http_client is not None:
            return self._send(self._http_client, request)
        with httpx2.Client() as http_client:
            return self._send(http_client, request)

    def _send(self, http_client: httpx2.Client, request: HttpRequest) -> httpx2.Response:
        # A model can think for minutes, so the client's own timeout would end good investigations.
        return http_client.request(
            request.method, request.url, headers=request.headers, content=request.body, timeout=None
        )

    async def wait(self, milliseconds: int) -> None:
        time.sleep(milliseconds / 1000)  # noqa: ASYNC251 - blocking is what this runtime is for.

    async def call(self, function: Callable[..., Any], /, *args: Any, **kwargs: Any) -> Any:
        returned = function(*args, **kwargs)
        if inspect.isawaitable(returned):
            if inspect.iscoroutine(returned):
                returned.close()  # Otherwise Python also warns that nothing awaited it.
            # Only the name, because the object it belongs to could show its connection details.
            name = getattr(function, "__qualname__", type(function).__name__)
            raise TypeError(f"{name} is async, which only works for an async decorated function")
        return returned

    async def run_all[Returned](self, coroutines: Sequence[Coroutine[Any, Any, Returned]]) -> list[Returned]:
        # One after another, because the tools of a sync function may not expect to run in other threads.
        return [await coroutine for coroutine in coroutines]


class AsyncRuntime:
    def __init__(self, http_client: httpx2.AsyncClient | None) -> None:
        self._http_client = http_client

    async def send_http_request(self, request: HttpRequest) -> httpx2.Response:
        if self._http_client is not None:
            return await self._send(self._http_client, request)
        async with httpx2.AsyncClient() as http_client:
            return await self._send(http_client, request)

    async def _send(self, http_client: httpx2.AsyncClient, request: HttpRequest) -> httpx2.Response:
        # As in `SyncRuntime`.
        return await http_client.request(
            request.method, request.url, headers=request.headers, content=request.body, timeout=None
        )

    async def wait(self, milliseconds: int) -> None:
        await asyncio.sleep(milliseconds / 1000)

    async def call(self, function: Callable[..., Any], /, *args: Any, **kwargs: Any) -> Any:
        if inspect.iscoroutinefunction(function):
            return await function(*args, **kwargs)
        # In a thread, because a sync function would block the event loop.
        returned = await asyncio.to_thread(function, *args, **kwargs)
        return await returned if inspect.isawaitable(returned) else returned

    async def run_all[Returned](self, coroutines: Sequence[Coroutine[Any, Any, Returned]]) -> list[Returned]:
        return await asyncio.gather(*coroutines)


def reject_async_functions(sync_function: FunctionType, passed_functions: dict[str, Callable[..., Any] | None]) -> None:
    for name, passed_function in passed_functions.items():
        if inspect.iscoroutinefunction(passed_function):
            raise TrypatchConfigError(f"{sync_function.__qualname__} is a sync function, so {name} can't be async")


def run_without_event_loop[Returned](coroutine: Coroutine[object, None, Returned]) -> Returned:
    """Runs a coroutine that never suspends, as with `SyncRuntime`. It also works inside a running event loop, where
    `asyncio.run` would raise."""
    try:
        coroutine.send(None)
    except StopIteration as finished:
        returned: Returned = finished.value
        return returned
    coroutine.close()
    raise RuntimeError("An investigation of a sync function tried to await")
