//! What the model is told when it should write or confirm an entry.
use super::entries::{EntryFailure, FailedEntry, MemoryEntry};
use crate::conversation::built_in_tools::{TEST_CEL_EXPRESSION, WAIT, built_in_tool_name};
use crate::expressions::CallData;
use crate::shared::json::LARGEST_EXACT_INTEGER;
use serde_json::{Value, json};

/// Stored calls have their whole arguments and error, which could be too long for the model.
const SHOWN_CALL_CHARACTERS: usize = 40_000;

fn cel_guide(args: &Value) -> String {
    let (args_description, argument) = if args.is_object() {
        (
            "by parameter name, so `args.order` is the one named `order`",
            "args.order",
        )
    } else {
        ("as shown above, so `args[0]` is the first one", "args[0]")
    };
    format!(
        r#"Memory expressions are CEL (cel.dev) over these variables:
- `error`: the thrown error as data: `name`, `message`, its own properties such as `status` or `code`, and `cause`; no stack trace.
- `args`: the call's arguments {args_description}.
- `functionName` and `timing` (`startedAt` timestamp, `durationMs`).
- `steps`, in builders only: the results of earlier steps by name.
Objects and errors become maps of their own data properties; computed properties and methods are left out. Dates are timestamps. Unreadable or circular values are `null`.
Rules:
- Numbers from the call and from steps are doubles: write `{argument}.qty * 2.0`, not `* 2`. Comparisons such as `error.status == 429` work either way. Wrap a value in `int()` where a tool takes a whole number.
- Whole numbers beyond {LARGEST_EXACT_INTEGER}, such as long ids, are integers instead, because a double would round them. Wrap one in `double()` to compute with doubles.
- Check that a field exists with `has(error.code)` or `"code" in error`. Reading a missing field fails.
- `matches()` takes RE2 regular expression syntax: no lookaheads or backreferences.
- Available: `&&`, `||`, `!`, `?:`, `in`, `size()`, `contains()`, `startsWith()`, `endsWith()`, `lowerAscii()`, `split()`, `join()`, `replace()`, `format()`, `trim()`, `substring()`, `int()`, `double()`, `string()`, `parseJson()` (JSON text to data, with numbers like those from the call), `cel.bind(name, value, expression)`, and the macros `exists`, `all`, `map`, `filter`. There are no loops or assignments.
- A builder's `outcomeExpression` writes the outcome as a map with quoted keys, e.g. `{{"type": "result", "result": {{"price": {argument}.qty * 2.0}}}}`."#
    )
}

/// Follows the prompt that describes the failed call. `failed_entries` are the ones that accept this call.
pub fn learning_instructions(call_data: &CallData, failed_entries: &[FailedEntry]) -> String {
    let failed_entries = describe_failed_entries(failed_entries);
    let instructions = [
        "Other calls may fail the same way. Besides the outcome, write `memory`: a matcher that is true for calls failing the same way as this one, and a builder that produces the right outcome (without `explanation`) for any call the matcher accepts.",
        "Matching calls then get the builder's outcome without an investigation or you, so make the matcher as narrow as the cause: match on what identifies the failure.",
        &failed_entries,
        &builder_guide(),
        "Set `memory` to `null` only when no builder can produce the right outcome for later calls, e.g. it depends on chance or on a judgment you would have to make again for each call.",
        &test_instruction(),
        &cel_guide(&call_data.args),
    ];
    let instructions = instructions.into_iter().filter(|text| !text.is_empty());
    instructions.collect::<Vec<_>>().join("\n\n")
}

/// Follows the prompt that describes the failed call. `step_results` and `outcome` are what the entry's builder gave for
/// it, already redacted.
pub fn confirmation_instructions(
    call_data: &CallData,
    entry: &MemoryEntry,
    step_results: &str,
    outcome: &str,
    failed_entries: &[FailedEntry],
) -> String {
    let mut instructions = vec![
        "A remembered matcher accepted this call. Decide whether its builder's outcome is correct for it, instead of investigating from scratch.".to_owned(),
        format!("Matcher: {}", entry.matcher),
        format!("Builder:\n{:#}", json!(entry.builder)),
    ];
    if !entry.builder.steps.is_empty() {
        instructions.push(format!(
            "The builder's steps already ran for this call and returned:\n{step_results}"
        ));
    }
    instructions.extend([
        format!("Builder outcome for this call:\n{outcome}"),
        format!(
            "Remembered at {}, last matched a call at {}. Investigations that agreed with it, including the one that learned it: {}.",
            entry.remembered_at, entry.last_matched_at, entry.confirmations
        ),
        format!(
            "First remembered call, for which the builder is correct:\n{}",
            describe_call(&entry.first_call)
        ),
    ]);
    if !entry.non_matching_calls.is_empty() {
        let mut description = "Calls the matcher must not match, numbered:".to_owned();
        for (index, call_data) in entry.non_matching_calls.iter().enumerate() {
            description += &format!("\n{}. {}", index + 1, describe_call(call_data));
        }
        instructions.push(description);
    }
    if !failed_entries.is_empty() {
        instructions.push(describe_failed_entries(failed_entries));
    }
    instructions.extend([
        "Answer `confirm` if the builder outcome is correct. Otherwise answer `adjust`: a new matcher that rejects this call if it fails differently, a new builder that produces its correct outcome if it fails the same way, or both; set the one you keep to `null`.".to_owned(),
        builder_guide(),
        test_instruction(),
        cel_guide(&call_data.args),
    ]);
    instructions.join("\n\n")
}

/// Comes before [`learning_instructions`] when the adjusted matcher rejects the call.
pub const ENTRY_REJECTS_CALL_NOW: &str = "The adjustment is saved, and the memory no longer matches this call. Now investigate this call as a new failure and return its outcome.";

/// Empty when there are none.
fn describe_failed_entries(failed_entries: &[FailedEntry]) -> String {
    if failed_entries.is_empty() {
        return String::new();
    }
    let mut description = "Memory written earlier for calls like this one failed and is no longer used. Don't write expressions that fail the same way:".to_owned();
    for failed in failed_entries {
        let failure = match &failed.failure {
            EntryFailure::BuilderFailed { message } => {
                format!("Its builder failed with \"{message}\"")
            }
            EntryFailure::ResultToolFailed { tool_name, message } => {
                format!("The result tool {tool_name} in its outcome failed with \"{message}\"")
            }
        };
        description += &format!(
            "\n\nMatcher: {}\nBuilder:\n{:#}\nLearned from this call:\n{}\n{failure} for this call:\n{}",
            failed.matcher,
            json!(failed.builder),
            describe_call(&failed.first_call),
            describe_call(&failed.failed_call),
        );
    }
    description
}

fn describe_call(call_data: &CallData) -> String {
    let description = format!("{:#}", call_data.error_and_args_as_plain_json());
    if description.chars().count() <= SHOWN_CALL_CHARACTERS {
        return description;
    }
    let shown: String = description.chars().take(SHOWN_CALL_CHARACTERS).collect();
    format!("{shown}... (cut short)")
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
    fn the_guide_reads_arguments_the_way_the_call_has_them() {
        for (args, reads, never_reads) in [
            (json!([{ "qty": 3 }]), "args[0]", "args.order"),
            (json!({ "order": { "qty": 3 } }), "args.order", "args[0]"),
        ] {
            let guide = cel_guide(&args);
            assert_eq!(guide.matches(reads).count(), 3, "{guide}");
            assert!(!guide.contains(never_reads), "{guide}");
        }
    }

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
