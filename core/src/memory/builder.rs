//! Builders, the part of an entry that computes the outcome for a call.
use crate::conversation::built_in_tools::{TEST_CEL_EXPRESSION, built_in_tool_name};
use crate::conversation::redaction::ConversationRedactor;
use crate::conversation::tools::Toolset;
use crate::expressions::{BuilderExpression, CallVariables};
use crate::outcome::answer_schema::{closed_object_schema, described, text_schema};
use crate::providers::ModelToolCall;
use crate::steps::ToolReply;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

/// Every step can keep a large result, or a tool's whole output, until the builder is done.
const LARGEST_STEP_RESULTS_BYTES: usize = 100_000_000;

/// A builder as the model writes it and memory stores it.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuilderSource {
    /// Run in order.
    pub steps: Vec<StepSource>,
    /// Its result is the outcome without the explanation.
    pub outcome_expression: String,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum StepSource {
    Expression {
        name: String,
        expression: String,
    },
    ToolCall {
        name: String,
        tool_name: String,
        input_expression: String,
    },
}

impl StepSource {
    fn name(&self) -> &str {
        match self {
            Self::Expression { name, .. } | Self::ToolCall { name, .. } => name,
        }
    }
}

pub fn build_builder_schema(description: &str) -> Value {
    let name =
        text_schema("Identifier later expressions read the step's result by, as `steps.<name>`.");
    let expression_step = described(
        "Computes a value with CEL.",
        closed_object_schema([
            ("type", json!({ "enum": ["expression"] })),
            ("name", name.clone()),
            (
                "expression",
                text_schema("CEL expression over the call and earlier `steps`."),
            ),
        ]),
    );
    let tool_call_step = described(
        "Calls an investigation tool; its result is the step's result.",
        closed_object_schema([
            ("type", json!({ "enum": ["toolCall"] })),
            ("name", name),
            ("toolName", json!({ "type": "string" })),
            (
                "inputExpression",
                text_schema(
                    "CEL expression over the call and earlier `steps` that evaluates to the tool's input map.",
                ),
            ),
        ]),
    );
    described(
        description,
        closed_object_schema([
            (
                "steps",
                json!({ "type": "array", "items": { "anyOf": [expression_step, tool_call_step] } }),
            ),
            (
                "outcomeExpression",
                text_schema(
                    "CEL expression over the call and `steps` that evaluates to the outcome, without its explanation.",
                ),
            ),
        ]),
    )
}

enum CompiledStep {
    Expression(BuilderExpression),
    ToolCall {
        tool_name: String,
        input_expression: BuilderExpression,
    },
}

/// Why there is no outcome for a call.
pub enum BuildError {
    /// An expression or a tool failed, so the entry is no good for this call.
    BuilderFailed(String),
    /// Nothing is wrong with the entry, but the investigation can't go on.
    InvestigationFailed(String),
}

/// What a builder gives for a call.
pub struct BuilderResult {
    pub outcome_without_explanation: Value,
    pub step_results: Map<String, Value>,
}

#[derive(Default)]
struct StepResults {
    by_name: Map<String, Value>,
    json_bytes: usize,
}

impl StepResults {
    fn add(&mut self, name: &str, result: Value) -> Result<(), String> {
        self.json_bytes += result.to_string().len();
        if self.json_bytes > LARGEST_STEP_RESULTS_BYTES {
            return Err(format!(
                "the results of all steps up to this one have more than {LARGEST_STEP_RESULTS_BYTES} bytes"
            ));
        }
        self.by_name.insert(name.to_owned(), result);
        Ok(())
    }
}

pub struct Builder {
    named_steps: Vec<(String, CompiledStep)>,
    outcome_expression: BuilderExpression,
}

impl Builder {
    /// The error is written for the model, which gets it back to fix the builder.
    pub fn compile(source: &BuilderSource) -> Result<Self, String> {
        let mut named_steps: Vec<(String, CompiledStep)> = Vec::new();
        for step in &source.steps {
            let name = step.name();
            if !is_identifier(name) {
                return Err(format!(
                    "Step name \"{name}\" must be an identifier: letters, digits and _, not starting with a digit"
                ));
            }
            if named_steps.iter().any(|(earlier, _)| earlier == name) {
                return Err(format!(
                    "Step name \"{name}\" is used twice, but every step needs its own name"
                ));
            }
            let compiled = compile_step(step).map_err(|error| in_step(name, &error))?;
            named_steps.push((name.to_owned(), compiled));
        }
        Ok(Self {
            named_steps,
            outcome_expression: BuilderExpression::compile(&source.outcome_expression)
                .map_err(|error| format!("outcomeExpression: {error}"))?,
        })
    }

    /// The outcome without its explanation. `None` when a step calls a tool, since a check mustn't have a tool's effects.
    pub fn build_without_tools(
        &self,
        call_variables: &CallVariables,
    ) -> Result<Option<Value>, String> {
        let mut step_results = StepResults::default();
        for (name, step) in &self.named_steps {
            let CompiledStep::Expression(expression) = step else {
                return Ok(None);
            };
            let result = expression
                .evaluate(call_variables, &step_results.by_name)
                .and_then(|result| step_results.add(name, result));
            result.map_err(|error| in_step(name, &error))?;
        }
        self.evaluate_outcome_expression(call_variables, &step_results)
            .map(Some)
    }

    /// Steps run one at a time, since each can read the results before it.
    pub async fn build(
        &self,
        call_variables: &CallVariables,
        toolset: &Toolset<'_>,
        redactor: &mut ConversationRedactor,
    ) -> Result<BuilderResult, BuildError> {
        let mut step_results = StepResults::default();
        for (name, step) in &self.named_steps {
            let failed = |error: String| BuildError::BuilderFailed(in_step(name, &error));
            let evaluate = |expression: &BuilderExpression| {
                let result = expression.evaluate(call_variables, &step_results.by_name);
                result.map_err(failed)
            };
            let result = match step {
                CompiledStep::Expression(expression) => evaluate(expression)?,
                CompiledStep::ToolCall {
                    tool_name,
                    input_expression,
                } => {
                    let input = evaluate(input_expression)?;
                    let reply = run_tool(toolset, redactor, tool_name, input).await;
                    match reply.map_err(BuildError::InvestigationFailed)? {
                        ToolReply::Output(output) => output,
                        ToolReply::Error(error) => {
                            return Err(failed(format!("{tool_name} failed: {error}")));
                        }
                    }
                }
            };
            step_results.add(name, result).map_err(failed)?;
        }
        let outcome_without_explanation = self
            .evaluate_outcome_expression(call_variables, &step_results)
            .map_err(BuildError::BuilderFailed)?;
        Ok(BuilderResult {
            outcome_without_explanation,
            step_results: step_results.by_name,
        })
    }

    fn evaluate_outcome_expression(
        &self,
        call_variables: &CallVariables,
        step_results: &StepResults,
    ) -> Result<Value, String> {
        self.outcome_expression
            .evaluate(call_variables, &step_results.by_name)
            .map_err(|error| format!("outcomeExpression: {error}"))
    }
}

async fn run_tool(
    toolset: &Toolset<'_>,
    redactor: &mut ConversationRedactor,
    tool_name: &str,
    input: Value,
) -> Result<ToolReply, String> {
    let call = ModelToolCall {
        name: tool_name.to_owned(),
        input,
    };
    match toolset.run(vec![call], redactor).await?.pop() {
        // `encode` can reply with a placeholder, but the next steps need the value itself.
        Some(ToolReply::Output(output)) => redactor.restore_value(output).map(ToolReply::Output),
        Some(error) => Ok(error),
        None => Err(format!("{tool_name} got no reply")),
    }
}

/// Later expressions read the step's result as `steps.<name>`.
fn is_identifier(name: &str) -> bool {
    let starts_with_digit = name.starts_with(|first: char| first.is_ascii_digit());
    let is_allowed = |character: char| character.is_ascii_alphanumeric() || character == '_';
    !name.is_empty() && !starts_with_digit && name.chars().all(is_allowed)
}

fn compile_step(step: &StepSource) -> Result<CompiledStep, String> {
    match step {
        StepSource::Expression { expression, .. } => {
            BuilderExpression::compile(expression).map(CompiledStep::Expression)
        }
        StepSource::ToolCall {
            tool_name,
            input_expression,
            ..
        } => {
            if *tool_name == built_in_tool_name(TEST_CEL_EXPRESSION) {
                return Err(format!(
                    "{tool_name} only exists while you write memory, so a step can't call it"
                ));
            }
            Ok(CompiledStep::ToolCall {
                tool_name: tool_name.clone(),
                input_expression: BuilderExpression::compile(input_expression)?,
            })
        }
    }
}

fn in_step(name: &str, error: &str) -> String {
    format!("Step \"{name}\": {error}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::expressions::CallData;
    use serde_json::json;

    fn build(steps: Value) -> Result<Option<Value>, String> {
        let call_variables = CallVariables::new(&CallData {
            function_name: "getQuote".to_owned(),
            error: json!({ "status": 429 }),
            args: json!([{ "qty": 3 }]),
            started_at: "2026-12-24T10:00:00Z".parse().unwrap(),
            duration_ms: 12.0,
        });
        let source = json!({ "steps": steps, "outcomeExpression": "steps" });
        let source = serde_json::from_value(source).unwrap();
        Builder::compile(&source)?.build_without_tools(&call_variables)
    }

    fn expression_step(name: &str, expression: &str) -> Value {
        json!({ "type": "expression", "name": name, "expression": expression })
    }

    fn tool_step(tool_name: &str, input_expression: &str) -> Value {
        json!({ "type": "toolCall", "name": "found", "toolName": tool_name, "inputExpression": input_expression })
    }

    #[test]
    fn runs_steps_in_order_until_one_calls_a_tool() {
        let double = expression_step("double", "args[0].qty * 2.0");
        let quadruple = expression_step("quadruple", "steps.double * 2.0");
        assert_eq!(
            build(json!([double, quadruple])),
            Ok(Some(json!({ "double": 6, "quadruple": 12 })))
        );
        assert_eq!(build(json!([double, tool_step("look_up", "{}")])), Ok(None));
    }

    #[test]
    fn says_which_step_is_wrong() {
        let one = expression_step("one", "1");
        for (steps, expected) in [
            (
                json!([expression_step("a-b", "1")]),
                "Step name \"a-b\" must be an identifier: letters, digits and _, not starting with a digit",
            ),
            (
                json!([one, one]),
                "Step name \"one\" is used twice, but every step needs its own name",
            ),
            (
                json!([expression_step("one", "error.nope")]),
                "Step \"one\": CEL evaluation failed: No such key: nope",
            ),
            (
                json!([tool_step("trypatch_builtin_test_cel_expression", "{}")]),
                "Step \"found\": trypatch_builtin_test_cel_expression only exists while you write memory, so a step can't call it",
            ),
        ] {
            assert_eq!(build(steps), Err(expected.to_owned()));
        }
        let invalid_input = build(json!([tool_step("look_up", "{")])).unwrap_err();
        assert!(invalid_input.starts_with("Step \"found\": Invalid CEL expression: "));
    }

    #[test]
    fn stops_when_the_steps_keep_too_much() {
        let long_text = json!("a".repeat(60_000_000));
        let mut step_results = StepResults::default();
        assert_eq!(step_results.add("one", long_text.clone()), Ok(()));
        let error = step_results.add("two", long_text).unwrap_err();
        assert!(error.ends_with("more than 100000000 bytes"), "{error}");
    }
}
