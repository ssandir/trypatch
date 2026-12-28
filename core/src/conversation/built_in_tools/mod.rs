//! The tools trypatch itself offers to the model, the same in every language.
mod encoding;
mod test_cel_expression;

pub use test_cel_expression::{TEST_CEL_EXPRESSION, build_test_cel_expression_tool};

use super::redaction::ConversationRedactor;
use super::tools::{OfferedTool, ToolRunner};
use crate::expressions::CallVariables;
use crate::options::InvestigationTool;
use crate::steps::ToolReply;
use crate::steps::stepped_investigation::LanguageLibrary;
use chrono::{DateTime, Utc};
use encoding::{LONGEST_VALUE_CHARACTERS, decode, encode};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::time::Duration;
use test_cel_expression::test_cel_expression;

/// The consumer's own tools can't have it, because the language library finds a tool by its name.
pub const BUILT_IN_TOOL_PREFIX: &str = "trypatch_builtin_";

pub const WAIT: &str = "wait";
/// The caller of the failed function waits along with the model.
const LONGEST_WAIT_MILLISECONDS: u64 = 10 * 60 * 1000;

/// A built-in tool that needs nothing from the language library except waiting.
pub enum CoreTool {
    Wait,
    Decode,
    Encode,
    TestCelExpression(CallVariables),
}

pub fn list_built_in_tools() -> Vec<OfferedTool> {
    let read_call_context = built_in_tool_name("read_call_context");
    vec![
        OfferedTool {
            definition: define_built_in_tool(
                WAIT,
                "Wait for the given number of milliseconds before continuing, e.g. to let a rate limit reset or a \
                transient failure clear before checking again.",
                json!({
                    "durationMs": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": LONGEST_WAIT_MILLISECONDS,
                        "description": "How long to wait, in milliseconds.",
                    },
                }),
                &["durationMs"],
            ),
            runner: ToolRunner::Core(CoreTool::Wait),
        },
        OfferedTool {
            definition: define_built_in_tool(
                "read_call_context",
                "Shows part of the failed call's error or arguments that the prompt cut short, e.g. shown as \"...\" \
                or \"more items\". Computed properties are not run.",
                json!({
                    "root": { "type": "string", "enum": ["error", "args"] },
                    "path": {
                        "type": "array",
                        "items": { "anyOf": [{ "type": "string" }, { "type": "integer", "minimum": 0 }] },
                        "description": "Property names and indexes from the root, e.g. [\"cause\", \"issues\", 0] for \
                            error.cause.issues[0]. Empty for the root itself.",
                    },
                }),
                &["root", "path"],
            ),
            runner: ToolRunner::Library {
                mcp_server: None,
                name: read_call_context,
            },
        },
        OfferedTool {
            definition: define_built_in_tool(
                "decode",
                "Decodes base64, base64url or hex to UTF-8 text, or a JWT into its header and payload with its time \
                claims as dates. The JWT signature is not verified.",
                json!({
                    "encoding": { "type": "string", "enum": ["base64", "base64url", "hex", "jwt"] },
                    "value": { "type": "string", "maxLength": LONGEST_VALUE_CHARACTERS },
                }),
                &["encoding", "value"],
            ),
            runner: ToolRunner::Core(CoreTool::Decode),
        },
        OfferedTool {
            definition: define_built_in_tool(
                "encode",
                "Encodes UTF-8 text as base64, base64url or hex. If the text has a placeholder in it, you get a placeholder \
                for the result, which you can use in tool inputs and in your answer.",
                json!({
                    "encoding": { "type": "string", "enum": ["base64", "base64url", "hex"] },
                    "value": { "type": "string", "maxLength": LONGEST_VALUE_CHARACTERS },
                }),
                &["encoding", "value"],
            ),
            runner: ToolRunner::Core(CoreTool::Encode),
        },
    ]
}

/// As the model sees it.
pub fn built_in_tool_name(unprefixed_name: &str) -> String {
    format!("{BUILT_IN_TOOL_PREFIX}{unprefixed_name}")
}

fn define_built_in_tool(
    unprefixed_name: &str,
    description: &str,
    properties: Value,
    required: &[&str],
) -> InvestigationTool {
    InvestigationTool {
        name: built_in_tool_name(unprefixed_name),
        description: description.to_owned(),
        parameters: Some(json!({
            "type": "object",
            "properties": properties,
            "required": required,
            "additionalProperties": false,
        })),
    }
}

impl CoreTool {
    pub async fn run(
        &self,
        library: &LanguageLibrary,
        input: Value,
        call_failed_at: DateTime<Utc>,
        redactor: &mut ConversationRedactor,
    ) -> Result<ToolReply, String> {
        let output = match self {
            Self::Wait => return wait(library, input).await,
            Self::Decode => parse_input(input).and_then(|input| decode(input, call_failed_at)),
            Self::Encode => parse_input(input).and_then(|input| encode(input, redactor)),
            Self::TestCelExpression(call_variables) => {
                parse_input(input).and_then(|input| test_cel_expression(input, call_variables))
            }
        };
        Ok(output.map_or_else(ToolReply::Error, ToolReply::Output))
    }
}

async fn wait(library: &LanguageLibrary, input: Value) -> Result<ToolReply, String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct WaitInput {
        duration_ms: u64,
    }
    let WaitInput { duration_ms } = match parse_input(input) {
        Ok(input) => input,
        Err(message) => return Ok(ToolReply::Error(message)),
    };
    if duration_ms > LONGEST_WAIT_MILLISECONDS {
        return Ok(ToolReply::Error(format!(
            "The longest possible wait is {LONGEST_WAIT_MILLISECONDS} ms"
        )));
    }
    library.wait(Duration::from_millis(duration_ms)).await?;
    Ok(ToolReply::Output(json!(format!("Waited {duration_ms} ms"))))
}

fn parse_input<Input: DeserializeOwned>(input: Value) -> Result<Input, String> {
    serde_json::from_value(input).map_err(|error| format!("Invalid input: {error}"))
}
