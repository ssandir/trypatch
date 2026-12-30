# Cancellation

[`timeout_ms`][trypatch] limits how long an investigation may take. For an async function, cancelling the task also stops it.

<<< ../examples/cancellation.py#cancellation

## Time limits

- `timeout_ms` starts with the investigation, not with the call. It includes waiting for a limiter slot, tools and `on_ai_investigation_end`, but not `on_investigation_start`.
- When the time is over, the reason is logged and the caller gets the original error.
- A tool can have its own `timeout_ms`, when it's `async def` (see [`tool`][tool]). It ends with [`TrypatchTimeoutError`][TrypatchTimeoutError]: the AI gets it from an investigation tool, and from a result tool it ends the investigation.

## Async functions

- When the task is cancelled, the investigation stops, and the caller gets the cancellation instead of the original error.
- Async tools and callbacks, connections to MCP servers and requests to the provider are cancelled too.
- Sync code that runs in a thread can't be stopped. The investigation ends without it, and what it returns is ignored.

## Sync functions

- Requests to the provider, calls of MCP tools and waiting stop when the time is over.
- Python can't stop a running tool or callback, so the investigation ends once it returns.
