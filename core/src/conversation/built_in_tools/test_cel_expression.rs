//! The `test_cel_expression` tool, with which the model checks an expression before it answers with it.
use super::{CoreTool, define_built_in_tool};
use crate::conversation::tools::{OfferedTool, ToolRunner};
use crate::expressions::{BuilderExpression, CallVariables, Matcher};
use crate::shared::json;
use serde::Deserialize;
use serde_json::{Map, Value, json};

pub const TEST_CEL_EXPRESSION: &str = "test_cel_expression";
const LONGEST_SHOWN_RESULT_BYTES: usize = 10_000;

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TestedExpression {
    Matcher {
        expression: String,
    },
    Builder {
        expression: String,
        /// A JSON object as text, because OpenAI's strict mode allows no objects with any keys.
        sample_step_results: Option<String>,
    },
}

pub fn build_test_cel_expression_tool(call_variables: CallVariables) -> OfferedTool {
    OfferedTool {
        definition: define_built_in_tool(
            TEST_CEL_EXPRESSION,
            "Compiles a memory matcher or builder expression and evaluates it against the current call, so you can check \
            it before answering. Fails with the error to fix.",
            json!({
                "kind": { "type": "string", "enum": ["matcher", "builder"] },
                "expression": { "type": "string", "description": "The CEL expression to test." },
                "sampleStepResults": {
                    "type": "string",
                    "description": "Builders only: a JSON object of sample results of earlier steps by step name, which \
                        the expression reads as `steps`. Defaults to no steps.",
                },
            }),
            &["kind", "expression"],
        ),
        runner: ToolRunner::Core(CoreTool::TestCelExpression(call_variables)),
    }
}

pub fn test_cel_expression(
    tested_expression: TestedExpression,
    call_variables: &CallVariables,
) -> Result<Value, String> {
    let result = match tested_expression {
        TestedExpression::Matcher { expression } => {
            json!(Matcher::compile(&expression)?.accepts(call_variables)?)
        }
        TestedExpression::Builder {
            expression,
            sample_step_results,
        } => {
            let step_results = parse_step_results(sample_step_results.as_deref())?;
            BuilderExpression::compile(&expression)?.evaluate(call_variables, &step_results)?
        }
    };
    let result_bytes = result.to_string().len();
    if result_bytes > LONGEST_SHOWN_RESULT_BYTES {
        return Ok(json!(format!(
            "The expression works, but its result is too long to show: {result_bytes} bytes"
        )));
    }
    Ok(result)
}

fn parse_step_results(sample_step_results: Option<&str>) -> Result<Map<String, Value>, String> {
    let Some(sample_step_results) = sample_step_results else {
        return Ok(Map::new());
    };
    json::parse(sample_step_results).map_err(|error| {
        format!("sampleStepResults must be a JSON object of step results by step name: {error}")
    })
}
