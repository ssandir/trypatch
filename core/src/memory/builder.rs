//! Builders, the part of an entry that computes the outcome for a call.
use crate::conversation::built_in_tools::{TEST_CEL_EXPRESSION, built_in_tool_name};
use crate::expressions::{BuilderExpression, CallVariables};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// A builder as the model writes it and memory stores it.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuilderSource {
    /// Run in order.
    pub steps: Vec<StepSource>,
    /// Its result is the outcome without the explanation.
    pub outcome_expression: String,
}

#[derive(Clone, Serialize, Deserialize)]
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

enum Step {
    Expression(BuilderExpression),
    ToolCall,
}

pub struct Builder {
    named_steps: Vec<(String, Step)>,
    outcome_expression: BuilderExpression,
}

impl Builder {
    /// The error is written for the model, which gets it back to fix the builder.
    pub fn compile(source: &BuilderSource) -> Result<Self, String> {
        let mut named_steps: Vec<(String, Step)> = Vec::new();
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
            outcome_expression: BuilderExpression::compile(&source.outcome_expression)?,
        })
    }

    /// The outcome without its explanation. `None` when a step calls a tool, since a check mustn't have a tool's effects.
    pub fn build_without_tools(
        &self,
        call_variables: &CallVariables,
    ) -> Result<Option<Value>, String> {
        let mut step_results = Map::new();
        for (name, step) in &self.named_steps {
            let Step::Expression(expression) = step else {
                return Ok(None);
            };
            let result = expression
                .evaluate(call_variables, &step_results)
                .map_err(|error| in_step(name, &error))?;
            step_results.insert(name.clone(), result);
        }
        self.outcome_expression
            .evaluate(call_variables, &step_results)
            .map(Some)
    }
}

/// Later expressions read the step's result as `steps.<name>`.
fn is_identifier(name: &str) -> bool {
    let starts_with_digit = name.starts_with(|first: char| first.is_ascii_digit());
    let is_allowed = |character: char| character.is_ascii_alphanumeric() || character == '_';
    !name.is_empty() && !starts_with_digit && name.chars().all(is_allowed)
}

fn compile_step(step: &StepSource) -> Result<Step, String> {
    match step {
        StepSource::Expression { expression, .. } => {
            BuilderExpression::compile(expression).map(Step::Expression)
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
            BuilderExpression::compile(input_expression).map(|_| Step::ToolCall)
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
}
