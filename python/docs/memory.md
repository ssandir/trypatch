# Memory

The same failure often comes back: a rate limit, a renamed field, a product that's gone. With [`memory`][AiInvestigation.memory], an investigation also writes down how to recognize the failure and how to build its outcome. Once enough investigations agree, later calls that fail the same way get that outcome without asking the AI.

<<< ../examples/memory.py#memory

## How it works

What memory keeps about one failure is an *entry*. It has a *matcher* (does a call fail the same way?) and a *builder* (which outcome does it get?), which the AI writes as [CEL](https://cel.dev) expressions.

| Entry | What a matching call gets | What comes next |
| --- | --- | --- |
| **Learned** | A short confirmation by the AI | Trusted, once [`confirmations_required`][InvestigationMemory.confirmations_required] investigations agree, the first one included |
| **Trusted** | The builder's outcome, without the AI and without a [limiter](./limiter.md) slot | Failed, when its builder or result tool fails |
| **Failed** | An investigation, or another entry that matches | Dropped, after three newer failed entries for the same failure |

- **Learning.** trypatch checks the expressions with the failed call: the matcher has to accept it, and the builder has to build the same outcome. The AI gets [`expression_retries`][InvestigationMemory.expression_retries] more tries to fix them. It can also decline, such as when the outcome depends on chance.
- **Confirming.** The AI sees the outcome the builder makes for the new call, and confirms it or changes the entry. A changed entry needs all its confirmations again.
- **Wrong matches.** When the AI finds that the call fails differently, it narrows the matcher and investigates the call as a new failure. After more than [`max_non_matching_calls`][InvestigationMemory.max_non_matching_calls] wrong matches, the entry is forgotten.
- **Builders can call tools.** A builder can call investigation tools, MCP tools and built-in ones before it builds the outcome, such as to wait out a rate limit. A builder that calls tools isn't checked when it's learned, because that would run them.
- **No AI reads what these tools return**, so only pass `investigation_tools` that are safe to call that way.
- **Failed entries.** An entry fails when its builder raises an error or its outcome doesn't fit your types, and when its result tool raises. In the last case, the call ends with the original error. The AI sees failed entries in later investigations of the same failure, so it doesn't repeat the mistake.

## What memory sees

- The error and the arguments, after [`sanitize_args`][InvestigationBehavior.sanitize_args]. Objects are reduced to their public attributes, without reading their properties.
- Each entry stores the call it was learned from, and the calls it wrongly matched or failed for. Redaction doesn't change them, so use `sanitize_args` to keep a value out of memory.

## Sharing memory between processes

By default, each decorated function remembers in its own process, until it ends. A [`store`][InvestigationMemory.store] shares memory between processes and keeps it:

<<< ../examples/memory.py#memory-store

- **Two methods.** An [`InvestigationMemoryStore`][InvestigationMemoryStore] needs `get(key)` and `set(key, value)`. A Redis client already fits.
- **A namespace is required.** [`namespace`][InvestigationMemory.namespace] keeps the memory of each function apart.
- **One text for each namespace.** It's read for every failed call and replaced on every change. Its size grows with what is remembered, so the store has to allow large enough values (DynamoDB items, for example, can have at most 400 KB).
- **The last write wins.** Processes that change the same namespace at once can undo each other's change. What's lost is learned or confirmed again.
- **Unreadable texts are replaced.** A text of another trypatch version, or one changed by hand, is logged as a warning and replaced by the next change.
- **A failing store ends the investigation**, and the caller gets the original error.

## Monitoring

[`on_ai_investigation_end`][AiInvestigation.on_ai_investigation_end] is called for every outcome, with its [`source`][ResolvedOutcome.source]: `investigation`, `memory_confirmation` or `memory`. An outcome from memory has the explanation of the investigation that learned it.
