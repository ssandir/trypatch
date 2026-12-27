//! A decorated function's options, named as in the JavaScript library.
use crate::json_text;
use crate::outcome::answer_schema::build_answer_schema;
use crate::providers::check_requests_can_be_written;
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Options {
    pub investigation_provider: ProviderOptions,
    #[serde(default)]
    pub investigation_behavior: InvestigationBehavior,
    pub result_schema: Option<Value>,
    #[serde(default)]
    pub custom_errors: Vec<CustomError>,
    #[serde(default)]
    pub investigation_tools: Vec<InvestigationTool>,
    #[serde(default)]
    pub result_tools: Vec<ResultTool>,
}

#[derive(Deserialize)]
#[serde(tag = "provider", rename_all = "kebab-case")]
pub enum ProviderOptions {
    Claude(ClaudeOptions),
    #[serde(rename = "openai")]
    OpenAi(OpenAiOptions),
    #[serde(rename = "openai-compatible")]
    OpenAiCompatible(OpenAiCompatibleOptions),
}

impl ProviderOptions {
    pub fn max_tool_iterations(&self) -> Option<u32> {
        match self {
            Self::Claude(options) => options.max_tool_iterations,
            Self::OpenAi(options) => options.max_tool_iterations,
            Self::OpenAiCompatible(options) => options.max_tool_iterations,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClaudeOptions {
    pub api_key: String,
    pub model: Option<String>,
    #[serde(rename = "baseURL")]
    pub base_url: Option<String>,
    pub api_version: Option<String>,
    pub max_tokens: Option<u64>,
    pub max_tool_iterations: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenAiOptions {
    pub api_key: String,
    pub model: Option<String>,
    #[serde(rename = "baseURL")]
    pub base_url: Option<String>,
    pub organization: Option<String>,
    pub project: Option<String>,
    pub max_tokens: Option<u64>,
    pub max_tool_iterations: Option<u32>,
}

/// For any service with an API like OpenAI's Chat Completions.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenAiCompatibleOptions {
    #[serde(rename = "baseURL")]
    pub base_url: String,
    pub model: String,
    pub api_key: Option<String>,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub supports_structured_outputs: bool,
    pub max_tokens: Option<u64>,
    pub max_tool_iterations: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct InvestigationBehavior {
    pub allow_direct_result_creation: bool,
    pub allow_cannot_determine: bool,
    pub allow_uncertain_result: bool,
    pub allow_no_applicable_outcome: bool,
    pub system_prompt: Option<String>,
}

impl Default for InvestigationBehavior {
    fn default() -> Self {
        Self {
            allow_direct_result_creation: true,
            allow_cannot_determine: true,
            allow_uncertain_result: true,
            allow_no_applicable_outcome: true,
            system_prompt: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CustomError {
    pub name: String,
    pub description: Option<String>,
    pub error_parameter_schema: Option<Value>,
}

/// A tool the model can call before it answers.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvestigationTool {
    pub name: String,
    pub description: String,
    pub parameters: Option<Value>,
}

/// A tool the model can pick as its answer.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResultTool {
    pub name: String,
    pub description: String,
    pub parameters: Option<Value>,
}

/// Options that passed every check, and the schema they give the model's answer.
pub struct CheckedOptions {
    pub options: Options,
    pub answer_schema: Value,
}

impl CheckedOptions {
    pub fn parse(options_json: &str) -> Result<Self, String> {
        let options: Options =
            json_text::parse(options_json).map_err(|error| format!("Invalid options: {error}"))?;
        let custom_error_names = options.custom_errors.iter().map(|error| &error.name);
        reject_empty_or_repeated_names("custom error", custom_error_names)?;
        let investigation_tool_names = options.investigation_tools.iter().map(|tool| &tool.name);
        reject_empty_or_repeated_names("investigation tool", investigation_tool_names)?;
        let result_tool_names = options.result_tools.iter().map(|tool| &tool.name);
        reject_empty_or_repeated_names("result tool", result_tool_names)?;
        check_requests_can_be_written(&options.investigation_provider)?;
        Ok(Self {
            answer_schema: build_answer_schema(&options)?,
            options,
        })
    }
}

/// The model picks by name, so a shared name could make it pick the wrong one.
fn reject_empty_or_repeated_names<'a>(
    kind: &str,
    names: impl Iterator<Item = &'a String>,
) -> Result<(), String> {
    let mut seen = HashSet::new();
    for name in names {
        if name.trim().is_empty() {
            return Err(format!("Every {kind} needs a non-empty name"));
        }
        if !seen.insert(name) {
            return Err(format!("More than one {kind} is named {name}"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse_error(changed: Value) -> String {
        let mut options =
            json!({ "investigationProvider": { "provider": "claude", "apiKey": "key" } });
        options
            .as_object_mut()
            .unwrap()
            .extend(changed.as_object().unwrap().clone());
        CheckedOptions::parse(&options.to_string())
            .err()
            .unwrap_or_default()
    }

    #[test]
    fn rejects_options_no_investigation_could_work_with() {
        let no_outcome = json!({ "investigationBehavior": {
            "allowDirectResultCreation": false,
            "allowCannotDetermine": false,
            "allowUncertainResult": false,
            "allowNoApplicableOutcome": false,
        } });
        let tool = json!({ "name": "list_price", "description": "Returns the list price." });
        for (changed, expected) in [
            (json!({}), ""),
            (no_outcome, "AI investigation has no possible outcome"),
            (
                json!({ "investigationProvider": { "provider": "openai", "apiKey": "key\n" } }),
                "Invalid provider options: RequestError: failed to parse header value",
            ),
            (
                json!({ "customErrors": [{ "name": " " }] }),
                "Every custom error needs a non-empty name",
            ),
            (
                json!({ "resultTools": [tool, tool] }),
                "More than one result tool is named list_price",
            ),
            (
                json!({ "resultSchema": { "type": "array", "items": { "$ref": "#" } } }),
                "Unsupported schema: reference `#` is circular",
            ),
        ] {
            assert_eq!(parse_error(changed), expected);
        }
    }
}
