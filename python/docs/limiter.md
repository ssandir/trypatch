# Limiting investigations

A failure that hits many calls at once, such as an outage, starts an investigation for each of them. An [`InvestigationLimiter`][InvestigationLimiter] limits how many ask the AI, so a burst of errors doesn't become a burst of AI requests.

<<< ../examples/limiter.py#limiter

## Behavior

- **Shared by whoever uses it.** Functions with the same limiter share its limits.
- **Waits for a free slot.** Once `max_concurrent` or `max_per_minute` is reached, later investigations wait in order. `max_wait_ms` limits the wait, and so does [`timeout_ms`](./cancellation.md).
- **Or skips.** An investigation is skipped with `wait_for_free_slot=False`, or when it gets no slot within `max_wait_ms`. A warning is logged, and the caller gets the original error. `on_investigation_start` has already run; `on_ai_investigation_end` isn't called.
- **Skips early when waiting can't help.** When `max_per_minute` allows no start within `max_wait_ms`, the investigation is skipped at once.
- **Covers asking the AI**, with its investigation tools and MCP servers. A result tool runs after the slot is given back. Skipped investigations don't count for `max_per_minute`.
- **In one process.** Each process has its own limits.
- **AI investigations only.** A custom investigation is your own code, so limit it there.
- **For your own code too**, by `with limiter:` or `async with limiter:`. It raises [`TrypatchLimitedError`][TrypatchLimitedError] when there is no slot.
- **With [memory](./memory.md)**, a call that waited looks again once it gets a slot, so it can reuse what another call learned meanwhile.

## Your own limiter

[`limiter`][AiInvestigation.limiter] accepts any object that works with `with`, or with `async with` for an async function. Raise [`TrypatchLimitedError`][TrypatchLimitedError] on entering it to skip an investigation, such as to share limits between servers:

<<< ../examples/limiter.py#own-limiter

- It's entered once for each investigation, so it can't be the result of a `@contextmanager` function.
- Any other error counts as a failed investigation.
- For a sync function, `timeout_ms` can't end the wait inside your own limiter.
