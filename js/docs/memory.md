---
title: Memory
---

# Memory

The same failure tends to come back: an upstream rate limit, a renamed field, a product that's gone. With {@linkcode AiInvestigationOptions.memory | memory}, an investigation also writes down how to recognize the failure and how to build its outcome. Once enough investigations agree, later calls failing the same way get that outcome right away, without a provider call.

{@includeCode ../examples/memory.ts#memory}

## How it works

- **Learning.** When no remembered failure matches, the call is investigated as usual. Next to its outcome, the AI writes a *matcher* (does a call fail the same way?) and a *builder* (what outcome does it get?) as [CEL](https://cel.dev) expressions. trypatch checks them against the call: the matcher must accept it and the builder must reproduce the outcome, with up to {@linkcode InvestigationMemoryOptions.expressionRetries | expressionRetries} more tries for the AI to fix them. The AI can also decline, e.g. when the outcome depends on chance. The entry is stored once the checks pass, before the outcome is applied, so calls failing the same way meanwhile get confirmation turns instead of investigations of their own.
- **Builder steps.** A builder can run steps before building the outcome: CEL expressions, and calls to any investigation tool, MCP and built-in tools included (e.g. wait out a `Retry-After`, then pick a retry result tool). A builder with tool steps isn't run to check it when learned, since that would run the tools.
- **Tools run unsupervised.** On reuse, a builder's tool steps run with no AI looking at their results, so only give `investigationTools` that are safe to call that way. If a tool step fails, the entry becomes a failed entry, as below.
- **Confirming.** A later call that the matcher accepts gets a short confirmation turn instead of a full investigation: the AI sees the builder's outcome for this call and when the entry was remembered and last matched, and confirms or adjusts it. Calls that match while it runs get confirmation turns of their own, so the entry is confirmed sooner.
- **Trusted.** Once {@linkcode InvestigationMemoryOptions.confirmationsRequired | confirmationsRequired} investigations agree (the learning one included), matching calls get the builder's outcome with no provider call and no {@linkcode AiInvestigationOptions.limiter | limiter} slot.
- **Adjusting.** In a confirmation, the AI can replace the matcher, the builder or both. If the new matcher no longer accepts the call, the call fails differently and is investigated as a new failure in the same turn. An entry whose matcher wrongly accepts more than {@linkcode InvestigationMemoryOptions.maxNonMatchingCalls | maxNonMatchingCalls} calls is forgotten.
- **Failed entries.** If a builder fails, or builds a value that doesn't fit your `resultSchema`, a result tool's parameters or a custom error's parameters, the entry becomes a failed entry and the next entry whose matcher accepts the call is tried; the call is investigated once none is left. If the result tool of a remembered outcome throws, the investigation that learned it included, that call ends with the tool's error and the entry becomes a failed entry. A call that's aborted or times out doesn't count as a failure.
- **Learning from failures.** A failed entry no longer gives outcomes, but investigations and confirmations of calls its matcher accepts are shown it, with where and why it failed, so the AI doesn't write the same mistake again. Of the failed entries whose matchers accept the same failed call, the latest 3 are kept.

## Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Learned: an investigation's matcher and builder pass their checks (count 1)
    Learned --> Confirming: a later call matches
    Confirming --> Confirming: confirmed (count + 1)
    Confirming --> Learned: adjusted (count back to 1)
    Confirming --> Trusted: count reaches confirmationsRequired
    Learned --> Trusted: confirmationsRequired is 1
    state "Failed entry" as FailedEntry
    Learned --> FailedEntry: builder or result tool fails
    Confirming --> FailedEntry: builder or result tool fails
    Trusted --> FailedEntry: builder or result tool fails
    Confirming --> Forgotten: too many wrongly matched calls
    FailedEntry --> Forgotten: 3 newer failed entries for the same failure
    Forgotten --> [*]
```

## What memory sees

- **The failed call as the investigation sees it:** `error`, `args`, the method's name and `timing`. `args` are the ones after {@linkcode InvestigationBehavior.sanitizeArgs | sanitizeArgs}.
- **Data properties only.** Errors and class instances become their own data properties (an error's `name`, `message` and `cause`, never its `stack`); getters and proxies aren't run.
- **Remembered calls are stored.** Each entry keeps the call it was learned from and the calls its matcher wrongly accepted, and a failed entry the call it failed for. Use `sanitizeArgs` to keep values out of memory, as you would out of prompts.

## Sharing memory across processes

By default each decorated method remembers in its own process, and memory is lost on restart. A {@linkcode InvestigationMemoryOptions.store | store} shares it across instances of your service and keeps it across deploys.

{@includeCode ../examples/memory.ts#memory-store}

- **Two methods.** An {@link InvestigationMemoryStore} only needs `get(key)` and `set(key, value)` with string values, so a `Keyv` instance works as is, and Redis, DynamoDB, S3 or similar take a few lines.
- **A namespace is required.** {@linkcode InvestigationMemoryOptions.namespace | namespace} keeps each method's memory apart in a shared store. It's not derived from the class name, which can collide or change once your code is minified.
- **One value per namespace.** Memory reads it on every failed call and rewrites it on every change, including at most once a minute per entry to record when its outcome was last used. Its size grows with what's remembered, so pick a store whose value limit fits (DynamoDB items, for example, max out at 400 KB).
- **Last write wins.** Processes changing the same namespace at once can overwrite each other's change; memory relearns or reconfirms what's lost.
- **A failing store ends the investigation**, and the method rethrows its original error. If it only fails after an outcome was used, trypatch logs a warning and the caller keeps that outcome.
- **Unreadable values are replaced.** A value memory can't read (from a different trypatch version, or edited by hand) is logged as a warning and overwritten by the next change.

## Monitoring

{@linkcode AiInvestigationOptions.onAiInvestigationEnd | onAiInvestigationEnd} runs for every outcome, with its {@link OutcomeSource | source}: `'investigation'`, `'memoryConfirmation'` or `'memory'`. Outcomes from memory reuse the explanation of the investigation that learned them. See [Monitoring](./monitoring.md).
