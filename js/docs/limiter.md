---
title: Limiting investigations
---

# Limiting investigations

A failure that hits many calls at once, such as an upstream outage, starts an investigation for each of them. An {@link InvestigationLimiter} caps the provider calls those investigations make, so a burst of errors doesn't turn into a burst of AI requests.

{@includeCode ../examples/limiter.ts#limiter}

## Behavior

- **Your choice of scope.** Each instance keeps its own counts. Decorators given the same instance as {@linkcode AiInvestigationOptions.limiter | limiter} share its limits; a decorator with its own instance is limited on its own.
- **Waits for a free slot.** Once {@linkcode InvestigationLimiterOptions.maxConcurrent | maxConcurrent} or {@linkcode InvestigationLimiterOptions.maxPerMinute | maxPerMinute} is reached, later investigations wait in order until a slot frees. {@linkcode InvestigationLimiterOptions.maxWaitMs | maxWaitMs} caps the wait; the investigation's {@linkcode TrypatchAiOptions.timeoutMs | timeoutMs} and your signal apply to it too.
- **Or skips.** With {@linkcode InvestigationLimiterOptions.waitForFreeSlot | waitForFreeSlot} set to `false`, or once `maxWaitMs` passes, the investigation is skipped: trypatch logs a warning and the method rethrows its original error. `onInvestigationStart` has already run; `onAiInvestigationEnd` isn't called.
- **Covers the provider call:** tool rounds and MCP servers. A picked result tool runs after the slot is freed, and skipped calls don't count towards `maxPerMinute`.
- **Per process.** Each running instance of your service has its own limits.
- **AI investigations only.** A custom investigation runs your own code, so limit it there.
- **Usable for your own work.** {@linkcode InvestigationLimiter.run | run} takes any async task, so other code can draw on the same limits.

## Waiting or skipping

- **Wait (the default) when nobody waits on the call live:** scrapers, queue consumers, scheduled jobs. A recovered value later beats a failure now, and a burst stays within your provider's rate limits instead of being dropped. Set `maxWaitMs` or `timeoutMs` so calls don't pile up during a long outage.
- **Skip when a caller waits on the method**, such as an HTTP request: its original error right away beats a recovered value after the queue.
- **With [memory](./memory.md)**, a call that waited checks memory again once it gets a slot, so it can reuse or confirm what another call learned meanwhile. Calls queued behind the first investigation of a new failure may still investigate it again, since memory stores the failure only once that investigation's outcome is applied.

## Your own limiter

`limiter` accepts any {@link InvestigationLimiterLike}: an object whose `run` either runs the task or rejects with {@link TrypatchLimitedError} to skip the investigation, e.g. to share limits across processes. Any other rejection counts as a failed investigation. A limiter that waits should stop once the `signal` passed to `run` aborts, and reject with its reason.

{@includeCode ../examples/limiter.ts#own-limiter}
