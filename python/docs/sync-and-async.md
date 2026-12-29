# Sync and async functions

`@trypatch` works with `def` and `async def` functions, the async ones on asyncio and Trio. "What you pass" on this page means tools, callbacks, `investigate`, a memory store and the `connect` of an MCP server.

## Sync functions

- An investigation blocks the thread the function runs in, as the function itself does.
- What you pass has to be sync too. An `async def` function raises [`TrypatchConfigError`][TrypatchConfigError] when the function is decorated.
- What you pass runs in the function's own thread, and tools run one after another.
- In a sync function called from async code, an investigation blocks the event loop. When it waits for a [limiter](./limiter.md) slot that an async call on the same loop holds, only `max_wait_ms` or `timeout_ms` ends the wait.

## Async functions

- What you pass can be sync or async.
- What you pass as sync code runs in another thread, so it doesn't block the event loop. **It has to be thread-safe, or async.**
- [`sanitize_args`][InvestigationBehavior.sanitize_args] and a [`prompt`][InvestigationBehavior.prompt] function are always sync, and run in the event loop.
- Tools the AI calls in the same turn run at the same time.

## Options that depend on it

| Option | Sync function | Async function |
| --- | --- | --- |
| [`http_client`][Claude.http_client] | `httpx2.Client` | `httpx2.AsyncClient` |
| [`limiter`][AiInvestigation.limiter] | works with `with` | works with `async with` |
| [`timeout_ms`][tool] of a tool | not available | for `async def` tools |

An [`InvestigationLimiter`][InvestigationLimiter] works with both, and sync and async functions can share one.
