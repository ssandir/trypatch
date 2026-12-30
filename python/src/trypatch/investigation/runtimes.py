"""How an investigation waits: it blocks the thread for a sync function, and awaits for an async one."""

import concurrent.futures
import functools
import inspect
import time
from collections.abc import AsyncGenerator, Callable, Coroutine, Iterable
from contextlib import AbstractAsyncContextManager, AbstractContextManager, asynccontextmanager
from dataclasses import dataclass
from typing import Any, Protocol

import anyio
import anyio.to_thread
import httpx2
from anyio.from_thread import BlockingPortal, start_blocking_portal

from ..errors import TrypatchLimitedError, TrypatchTimeoutError
from .investigation_limiter import InvestigationLimiter
from .mcp_connections import McpConnections


@dataclass(frozen=True)
class HttpRequest:
    method: str
    url: str
    headers: list[tuple[str, str]]
    body: str


@dataclass(frozen=True)
class HttpResponse:
    status: int
    headers: list[tuple[str, str]]
    body: str


class Runtime(Protocol):
    """Belongs to one failed call."""

    def limit_time(self, milliseconds: int | None, limited: str) -> AbstractAsyncContextManager[None]:
        """Raises `TrypatchTimeoutError` when the code inside takes longer. `limited` says in its message what that was."""
        ...

    async def send_http_request(self, request: HttpRequest) -> HttpResponse: ...

    async def wait(self, milliseconds: int) -> None: ...

    def hold_limiter_slot(self, limiter: Any) -> AbstractAsyncContextManager[None]: ...

    async def call(self, function: Callable[..., Any], /, *args: Any, **kwargs: Any) -> Any:
        """Calls a function of the consumer."""

    async def run_all[Returned](self, coroutines: Iterable[Coroutine[Any, Any, Returned]]) -> list[Returned]: ...

    def open_mcp_connections(self) -> AbstractAsyncContextManager[McpConnections]: ...

    async def call_in_event_loop[**Params, Returned](
        self, function: Callable[Params, Coroutine[Any, Any, Returned]], /, *args: Params.args, **kwargs: Params.kwargs
    ) -> Returned:
        """Calls a method of the open MCP connections."""
        ...


# About 16 ms on Windows with Python 3.12, and far below 1 ms everywhere else.
_CLOCK_STEP_SECONDS = time.get_clock_info("monotonic").resolution


class DeadlinePassed(BaseException):
    """Stops everything up to where the deadline was set. Not an `Exception`, so that nothing in between takes it for a
    failed tool, as with `asyncio.CancelledError`."""


class SyncRuntime:
    """Its methods are `async` so that investigations are written only once, but they never suspend. It can't interrupt the
    consumer's functions, so a deadline takes effect when they return."""

    def __init__(self, http_client: httpx2.Client | None) -> None:
        self._http_client = http_client
        self._deadline_monotonic_seconds: float | None = None
        self._mcp_event_loop: BlockingPortal | None = None

    @asynccontextmanager
    async def limit_time(self, milliseconds: int | None, limited: str) -> AsyncGenerator[None]:
        if milliseconds is None:
            yield
            return
        # One deadline is enough, because only the whole investigation of a sync function can have a time limit.
        self._deadline_monotonic_seconds = time.monotonic() + milliseconds / 1000
        try:
            yield
        except DeadlinePassed:
            raise _create_timeout_error(milliseconds, limited) from None

    def _raise_if_deadline_passed(self) -> None:
        seconds_left = self._get_seconds_left()
        # After waiting until the deadline, the clock can still be up to one step behind it.
        if seconds_left is not None and seconds_left <= _CLOCK_STEP_SECONDS:
            raise DeadlinePassed

    def _get_seconds_left(self) -> float | None:
        if self._deadline_monotonic_seconds is None:
            return None
        return max(0, self._deadline_monotonic_seconds - time.monotonic())

    async def send_http_request(self, request: HttpRequest) -> HttpResponse:
        if self._http_client is not None:
            return self._send(self._http_client, request)
        with httpx2.Client() as http_client:
            return self._send(http_client, request)

    def _send(self, http_client: httpx2.Client, request: HttpRequest) -> HttpResponse:
        # A model can think for minutes, so the client's own timeout would end good investigations.
        timeout = self._get_seconds_left()
        # With 0 seconds left, connecting would fail as if the provider was down.
        self._raise_if_deadline_passed()
        body = b""
        try:
            with http_client.stream(
                request.method, request.url, headers=request.headers, content=request.body, timeout=timeout
            ) as response:
                for chunk in response.iter_bytes():
                    body += chunk
                    # `timeout` only limits the time between chunks, and some providers send blank ones while they work.
                    self._raise_if_deadline_passed()
        except httpx2.TimeoutException:
            self._raise_if_deadline_passed()
            raise
        text = body.decode(response.encoding or "utf-8", errors="replace")
        return HttpResponse(response.status_code, response.headers.multi_items(), text)

    async def wait(self, milliseconds: int) -> None:
        seconds = milliseconds / 1000
        seconds_left = self._get_seconds_left()
        time.sleep(seconds if seconds_left is None else min(seconds, seconds_left))  # noqa: ASYNC251 - blocking is what this runtime is for.
        self._raise_if_deadline_passed()

    @asynccontextmanager
    async def hold_limiter_slot(
        self, limiter: InvestigationLimiter | AbstractContextManager[object]
    ) -> AsyncGenerator[None]:
        seconds_left = self._get_seconds_left()
        if isinstance(limiter, InvestigationLimiter) and seconds_left is not None:
            limiter = limiter.wait_at_most(seconds_left)
        try:
            with limiter:
                self._raise_if_deadline_passed()
                yield
        except TrypatchLimitedError:
            self._raise_if_deadline_passed()
            raise

    async def call(self, function: Callable[..., Any], /, *args: Any, **kwargs: Any) -> Any:
        returned = function(*args, **kwargs)
        if inspect.isawaitable(returned):
            if inspect.iscoroutine(returned):
                returned.close()  # Otherwise Python also warns that nothing awaited it.
            # Only the name, because the object it belongs to could show its connection details.
            name = getattr(function, "__qualname__", type(function).__name__)
            raise TypeError(f"{name} is async, which only works for an async decorated function")
        self._raise_if_deadline_passed()
        return returned

    async def run_all[Returned](self, coroutines: Iterable[Coroutine[Any, Any, Returned]]) -> list[Returned]:
        # One after another, because the tools of a sync function may not expect to run in other threads.
        return [await coroutine for coroutine in coroutines]

    @asynccontextmanager
    async def open_mcp_connections(self) -> AsyncGenerator[McpConnections]:
        # In a thread, because the `mcp` library needs an event loop, and the function's own thread may already run one.
        with (
            start_blocking_portal() as self._mcp_event_loop,
            self._mcp_event_loop.wrap_async_context_manager(McpConnections()) as mcp_connections,
        ):
            yield mcp_connections

    async def call_in_event_loop[**Params, Returned](
        self, function: Callable[Params, Coroutine[Any, Any, Returned]], /, *args: Params.args, **kwargs: Params.kwargs
    ) -> Returned:
        if self._mcp_event_loop is None:
            raise RuntimeError("There are no open MCP connections")
        call = self._mcp_event_loop.start_task_soon(functools.partial(function, *args, **kwargs))
        concurrent.futures.wait([call], timeout=self._get_seconds_left())
        if not call.done():
            call.cancel()
        self._raise_if_deadline_passed()
        returned: Returned = call.result()
        return returned


class AsyncRuntime:
    """Stops when the consumer cancels the task, or at a deadline. A sync function that already runs in a thread can't be
    stopped, so it goes on without anything waiting for it."""

    def __init__(self, http_client: httpx2.AsyncClient | None) -> None:
        self._http_client = http_client

    @asynccontextmanager
    async def limit_time(self, milliseconds: int | None, limited: str) -> AsyncGenerator[None]:
        if milliseconds is None:
            yield
            return
        with anyio.move_on_after(milliseconds / 1000) as time_limit:
            yield
        if time_limit.cancelled_caught:
            raise _create_timeout_error(milliseconds, limited)

    async def send_http_request(self, request: HttpRequest) -> HttpResponse:
        if self._http_client is not None:
            return await self._send(self._http_client, request)
        async with httpx2.AsyncClient() as http_client:
            return await self._send(http_client, request)

    async def _send(self, http_client: httpx2.AsyncClient, request: HttpRequest) -> HttpResponse:
        # As in `SyncRuntime`.
        response = await http_client.request(
            request.method, request.url, headers=request.headers, content=request.body, timeout=None
        )
        return HttpResponse(response.status_code, response.headers.multi_items(), response.text)

    async def wait(self, milliseconds: int) -> None:
        await anyio.sleep(milliseconds / 1000)

    @asynccontextmanager
    async def hold_limiter_slot(self, limiter: AbstractAsyncContextManager[object]) -> AsyncGenerator[None]:
        await limiter.__aenter__()
        try:
            yield
        finally:
            # Otherwise a cancelled call couldn't await anything here, and the slot would stay taken.
            with anyio.CancelScope(shield=True):
                await limiter.__aexit__(None, None, None)

    async def call(self, function: Callable[..., Any], /, *args: Any, **kwargs: Any) -> Any:
        if inspect.iscoroutinefunction(function):
            return await function(*args, **kwargs)
        # In a thread, because a sync function would block the event loop.
        returned = await anyio.to_thread.run_sync(functools.partial(function, *args, **kwargs), abandon_on_cancel=True)
        return await returned if inspect.isawaitable(returned) else returned

    async def run_all[Returned](self, coroutines: Iterable[Coroutine[Any, Any, Returned]]) -> list[Returned]:
        return list(await anyio.gather(*coroutines))

    def open_mcp_connections(self) -> AbstractAsyncContextManager[McpConnections]:
        return McpConnections()

    async def call_in_event_loop[**Params, Returned](
        self, function: Callable[Params, Coroutine[Any, Any, Returned]], /, *args: Params.args, **kwargs: Params.kwargs
    ) -> Returned:
        return await function(*args, **kwargs)


def _create_timeout_error(milliseconds: int, limited: str) -> TrypatchTimeoutError:
    return TrypatchTimeoutError(f"{limited} timed out after {milliseconds} ms")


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
