# Shared cases

Every language's library has to pass these cases, which keeps the libraries in sync. Each case calls a decorated function that always fails, plays the provider, and says what the caller gets.

- `decoratedFunction.json`: the options of the function every case calls, `getQuote(order)`. A tool gives its `results` in order and then repeats the last one.
- `cases/*.json`: the cases, grouped by topic.

## A case

| Field | What it holds |
| --- | --- |
| `options` | Options for this case only, named as in the JavaScript library |
| `toolResults` | Results that replace a tool's own, by tool name |
| `calls` | The calls, made one after another: the `order` argument, the properties of the `error` the function throws, and what's `expected` |
| `providerReplies` | The reply to each request: the model's JSON `answer`, its raw `text`, its `toolCalls`, or an `httpError` |
| `expected.providerRequests` | How many requests the provider got, retries included |
| `expected.toolRuns` | Which investigation and result tools ran, in order; built-in tools aren't listed |
| `expected.neverSentToProvider` | Text no request may contain |
| `expected.memory` | What the memory store holds at the end |

A call's `expected` has what it `returns` or `throws`, and the `outcome` that `onAiInvestigationEnd` got, or `null` when it isn't called. `"originalError"` is the error the function threw. Other errors list only the properties to compare, so `{}` accepts any error: its wording comes from the language's schema library.

Two placeholders are filled in when a case runs:

- `$ORDER`: how an expression reads the `order` argument, `args[0]` in JavaScript and `args.order` in Python
- `$EMAIL_PLACEHOLDER`: what the request showed instead of the email

## End-to-end cases

`e2eCases.json` lists what each language's `e2e/` folder tests with a real AI provider. A case's `name` is the name of its test file, such as `claude-memory.e2e.ts` and `test_claude_memory.py`. Only the names are compared, so `scenario` and `checks` are written for people.

## Changing cases

Cases describe the documented behavior. When a library gets one wrong, keep the case and list it as failing in that library's test, e.g. [`js/src/sharedCases.spec.ts`](../js/src/sharedCases.spec.ts).
