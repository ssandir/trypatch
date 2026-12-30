# Monitoring

When trypatch recovers a call, the caller sees a success, so your usual error handling never sees the failure. Callbacks let you report it to an error tracker, a metric or your own logs.

<<< ../examples/monitoring.py#monitoring

## `on_investigation_start`

[`on_investigation_start`][trypatch] is called when the function fails, before the investigation. It gets the [`FailedCall`][FailedCall].

## `on_ai_investigation_end`

[`on_ai_investigation_end`][AiInvestigation.on_ai_investigation_end] is called once the AI's outcome was used, before the caller gets it. It gets the same `FailedCall` and a [`ResolvedOutcome`][ResolvedOutcome]: the value the caller gets, or the error the outcome ended with.

It isn't called when there is no outcome, such as after a provider error or when the time is over.

## Behavior of callbacks

- **The caller waits for them.**
- **An error in a callback counts.** In `on_investigation_start` it skips the investigation, and in `on_ai_investigation_end` it discards a recovered value. The caller gets the original error, unless the callback raised [one that replaces it](./recovery.md#when-there-is-no-value).
- **They get the real values.** See [Redaction](./redaction.md#what-is-not-redacted).

## Logging

trypatch logs to the standard logger named `trypatch`:

| Level | What |
| --- | --- |
| `ERROR` | An investigation that ended without a value, with its traceback |
| `WARNING` | Skipped investigations, unavailable MCP servers, and problems with memory |
| `INFO` | Each recovered call, with the AI's explanation |

As with every Python library, `INFO` messages only appear when you turn them on:

```python
import logging

logging.basicConfig()
logging.getLogger("trypatch").setLevel(logging.INFO)
```
