//! What the model is told when it should write an entry.
use crate::conversation::built_in_tools::{TEST_CEL_EXPRESSION, WAIT, built_in_tool_name};
use serde_json::{Value, json};

const CEL_GUIDE: &str = r#"Memory expressions are CEL (cel.dev) over these variables:
- `error`: the thrown error as data: `name`, `message`, its own properties such as `status` or `code`, and `cause`; no stack trace.
- `args`: the call's arguments as shown above, so `args[0]` is the first one.
- `functionName` and `timing` (`startedAt` timestamp, `durationMs`).
- `steps`, in builders only: the results of earlier steps by name.
Objects and errors become maps of their own data properties; computed properties and methods are left out. Dates are timestamps. Unreadable or circular values are `null`.
Rules:
- Numbers from the call and from steps are doubles: write `args[0].qty * 2.0`, not `* 2`. Comparisons such as `error.status == 429` work either way. Wrap a value in `int()` where a tool takes a whole number.
- Check that a field exists with `has(error.code)` or `"code" in error`. Reading a missing field fails.
- `matches()` takes RE2 regular expression syntax: no lookaheads or backreferences.
- Available: `&&`, `||`, `!`, `?:`, `in`, `size()`, `contains()`, `startsWith()`, `endsWith()`, `lowerAscii()`, `split()`, `join()`, `replace()`, `format()`, `trim()`, `substring()`, `int()`, `double()`, `string()`, `parseJson()` (JSON text to data, numbers as doubles), `cel.bind(name, value, expression)`, and the macros `exists`, `all`, `map`, `filter`. There are no loops or assignments.
- A builder's `outcomeExpression` writes the outcome as a map with quoted keys, e.g. `{"type": "result", "result": {"price": args[0].qty * 2.0}}`."#;

/// Follows the prompt that describes the failed call.
pub fn learning_instructions() -> String {
    [
        "Other calls may fail the same way. Besides the outcome, write `memory`: a matcher that is true for calls failing the same way as this one, and a builder that produces the right outcome (without `explanation`) for any call the matcher accepts.",
        "Matching calls then get the builder's outcome without an investigation or you, so make the matcher as narrow as the cause: match on what identifies the failure.",
        &builder_guide(),
        "Set `memory` to `null` only when no builder can produce the right outcome for later calls, e.g. it depends on chance or on a judgment you would have to make again for each call.",
        &test_instruction(),
        CEL_GUIDE,
    ]
    .join("\n\n")
}

pub fn expression_retry_prompt(problem: &str) -> String {
    format!(
        "Your memory expressions failed their check: {problem}\nReturn the same outcome with fixed expressions, or `memory` set to `null`."
    )
}

fn builder_guide() -> String {
    format!(
        "A builder is `steps` that run in order, then an `outcomeExpression` that builds the outcome from the call and the steps' results. Decide where each part of the outcome comes from:
- What you found that holds for every call the matcher accepts, e.g. a value you looked up that doesn't differ between calls: write it into the expression as a literal.
- Values that differ between calls: compute them from `args` and `error`.
- A tool step, only for what expressions can't do: an effect the outcome needs (waiting before a retry), a conversion CEL lacks (decoding), or a lookup whose answer depends on the call (reading a file at a path from `args`).
Tool steps run on every reuse with nobody checking their results, so use as few as the outcome needs.
Every step has a `name`, an identifier later expressions read its result by as `steps.<name>`. An `expression` step computes a value. A `toolCall` step calls one of your investigation tools by the name you call it with, with the map its `inputExpression` builds as input; its result is what the tool returns, as data. Result tools belong in the outcome, not in steps.
For example, a rate limit whose error says how long to wait before retrying:
{:#}",
        retry_after_example()
    )
}

fn retry_after_example() -> Value {
    json!({
        "steps": [
            { "type": "expression", "name": "delayMs", "expression": "int(error.retryAfterSeconds * 1000.0)" },
            { "type": "toolCall", "name": "waited", "toolName": built_in_tool_name(WAIT), "inputExpression": r#"{"durationMs": steps.delayMs}"# },
        ],
        "outcomeExpression": r#"{"type": "resultTool", "toolName": "retry", "input": {}}"#,
    })
}

fn test_instruction() -> String {
    format!(
        "Check every expression with the {} tool before answering; for one that reads `steps`, pass sample results of the earlier steps.",
        built_in_tool_name(TEST_CEL_EXPRESSION)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::expressions::{CallData, CallVariables};
    use crate::memory::builder::Builder;

    #[test]
    fn the_example_builder_compiles() {
        let source = serde_json::from_value(retry_after_example()).unwrap();
        let builder = Builder::compile(&source).unwrap();
        let call_variables = CallVariables::new(&CallData {
            function_name: "getQuote".to_owned(),
            error: json!({ "retryAfterSeconds": 2 }),
            args: json!([]),
            started_at: "2026-12-24T10:00:00Z".parse().unwrap(),
            duration_ms: 12.0,
        });
        assert_eq!(builder.build_without_tools(&call_variables), Ok(None));
    }
}
