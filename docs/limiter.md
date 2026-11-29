---
title: Limiting investigations
---

# Limiting investigations

A failure that hits many calls at once, such as an upstream outage, starts an investigation for each of them. An {@link InvestigationLimiter} caps the provider calls those investigations make, so a burst of errors doesn't turn into a burst of AI requests.

{@includeCode ../examples/limiter.ts#limiter}

## Behavior

- **Your choice of scope.** Each instance keeps its own counts. Decorators given the same instance as {@linkcode AiInvestigationOptions.limiter | limiter} share its limits; a decorator with its own instance is limited on its own.
- **Skips, never waits.** Once {@linkcode InvestigationLimiterOptions.maxConcurrent | maxConcurrent} or {@linkcode InvestigationLimiterOptions.maxPerMinute | maxPerMinute} is reached, the investigation is skipped: trypatch logs a warning and the method rethrows its original error. `onInvestigationStart` has already run; `onAiInvestigationEnd` isn't called.
- **Covers the provider call:** tool rounds, MCP servers and Cursor polling. A picked result tool runs after the slot is freed, and skipped calls don't count towards `maxPerMinute`.
- **Per process.** Each running instance of your service has its own limits.
- **AI investigations only.** A custom investigation runs your own code, so limit it there.
- **Usable for your own work.** {@linkcode InvestigationLimiter.run | run} takes any async task, so other code can draw on the same limits.

## Your own limiter

`limiter` accepts any {@link InvestigationLimiterLike}: an object whose `run` either runs the task or rejects with {@link TrypatchLimitedError} to skip the investigation, e.g. to share limits across processes. Any other rejection counts as a failed investigation.

{@includeCode ../examples/limiter.ts#own-limiter}
