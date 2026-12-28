//! A decorated function's options, named as in the JavaScript library.
use crate::conversation::built_in_tools::BUILT_IN_TOOL_PREFIX;
use crate::conversation::redaction::check_redact_options;
use crate::outcome::answer_schema::build_answer_schema;
use crate::providers::{check_requests_can_be_written, is_allowed_in_tool_name};
use crate::shared::json;
use serde::de::Error;
use serde::{Deserialize, Deserializer};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Options {
    pub investigation_provider: ProviderOptions,
    #[serde(default)]
    pub investigation_behavior: InvestigationBehavior,
    /// `None` when the consumer turned redaction off with `false`.
    #[serde(
        default = "redact_with_defaults",
        deserialize_with = "read_false_or_redact_options"
    )]
    pub redact_config: Option<RedactOptions>,
    pub result_schema: Option<Value>,
    #[serde(default)]
    pub custom_errors: Vec<CustomError>,
    #[serde(default)]
    pub investigation_tools: Vec<InvestigationTool>,
    #[serde(default)]
    pub mcp_servers: Vec<McpServer>,
    #[serde(default)]
    pub result_tools: Vec<ResultTool>,
    /// `None` when the consumer didn't turn memory on.
    pub memory: Option<MemoryOptions>,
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
    pub allow_safe_toolbox: bool,
    pub system_prompt: Option<String>,
}

impl Default for InvestigationBehavior {
    fn default() -> Self {
        Self {
            allow_direct_result_creation: true,
            allow_cannot_determine: true,
            allow_uncertain_result: true,
            allow_no_applicable_outcome: true,
            allow_safe_toolbox: true,
            system_prompt: None,
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct RedactOptions {
    /// Ids or tags of bundled detectors, to use instead of the default ones.
    pub only: Vec<String>,
    pub enable: Vec<String>,
    pub disable: Vec<String>,
    /// Values that are never redacted.
    pub allow: Vec<String>,
    /// Words that are always redacted.
    pub terms: Vec<String>,
    pub terms_case_sensitive: bool,
    pub patterns: Vec<RedactPattern>,
}

#[derive(Clone, PartialEq, Eq, Hash, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RedactPattern {
    /// Shown to the model in the placeholder, such as `[FR_ORDER_ID_…]` for `order_id`.
    pub id: String,
    pub pattern: String,
}

fn redact_with_defaults() -> Option<RedactOptions> {
    Some(RedactOptions::default())
}

fn read_false_or_redact_options<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<RedactOptions>, D::Error> {
    let value = Value::deserialize(deserializer)?;
    if value == false {
        return Ok(None);
    }
    serde_json::from_value(value)
        .map(Some)
        .map_err(D::Error::custom)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CustomError {
    pub name: String,
    pub description: Option<String>,
    pub error_parameter_schema: Option<Value>,
}

/// A tool the model can call before it answers.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvestigationTool {
    pub name: String,
    pub description: String,
    pub parameters: Option<Value>,
}

/// How to connect to the server stays in the language library.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpServer {
    pub name: String,
    /// `None` allows all the server's tools.
    pub allowed_tools: Option<Vec<String>>,
}

/// A tool the model can pick as its answer.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResultTool {
    pub name: String,
    pub description: String,
    pub parameters: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct MemoryOptions {
    /// Keeps functions apart in a shared store. The language library requires it with a store.
    pub namespace: Option<String>,
    /// How many investigations have to agree on an entry, the first one included, before calls reuse it unchecked.
    pub confirmations_required: u32,
    /// How often the model may fix expressions that fail their check.
    pub expression_retries: u32,
    /// How many calls an entry's matcher may wrongly accept before the entry is forgotten instead of adjusted.
    pub max_non_matching_calls: usize,
}

impl Default for MemoryOptions {
    fn default() -> Self {
        Self {
            namespace: None,
            // With fewer, one or two wrong investigations could decide every later call.
            confirmations_required: 3,
            expression_retries: 1,
            max_non_matching_calls: 3,
        }
    }
}

/// Options that passed every check, and the schema they give the model's answer.
pub struct CheckedOptions {
    pub options: Options,
    pub answer_schema: Value,
}

impl CheckedOptions {
    pub fn parse(options_json: &str) -> Result<Self, String> {
        let options: Options =
            json::parse(options_json).map_err(|error| format!("Invalid options: {error}"))?;
        let custom_error_names = options.custom_errors.iter().map(|error| &error.name);
        reject_empty_or_repeated_names("custom error", custom_error_names)?;
        let investigation_tool_names = options.investigation_tools.iter().map(|tool| &tool.name);
        reject_empty_or_repeated_names("investigation tool", investigation_tool_names)?;
        reject_built_in_tool_names(&options.investigation_tools)?;
        let mcp_server_names = options.mcp_servers.iter().map(|server| &server.name);
        reject_empty_or_repeated_names("MCP server", mcp_server_names)?;
        reject_unusable_mcp_server_names(&options.mcp_servers)?;
        let result_tool_names = options.result_tools.iter().map(|tool| &tool.name);
        reject_empty_or_repeated_names("result tool", result_tool_names)?;
        if let Some(redact_options) = &options.redact_config {
            let pattern_ids = redact_options.patterns.iter().map(|pattern| &pattern.id);
            reject_empty_or_repeated_names("redaction pattern", pattern_ids)?;
            check_redact_options(redact_options)?;
        }
        if let Some(memory_options) = &options.memory
            && memory_options.confirmations_required == 0
        {
            return Err("Memory needs at least one confirmation".to_owned());
        }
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

fn reject_built_in_tool_names(tools: &[InvestigationTool]) -> Result<(), String> {
    for InvestigationTool { name, .. } in tools {
        if name.starts_with(BUILT_IN_TOOL_PREFIX) {
            return Err(format!(
                "The investigation tool name {name} can't start with {BUILT_IN_TOOL_PREFIX}"
            ));
        }
    }
    Ok(())
}

/// The model sees the server's name in front of its tools' names.
fn reject_unusable_mcp_server_names(servers: &[McpServer]) -> Result<(), String> {
    for McpServer { name, .. } in servers {
        if !name.chars().all(is_allowed_in_tool_name) {
            return Err(format!(
                "The MCP server name {name} can only have the characters a-z, A-Z, 0-9, _ and -"
            ));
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
    fn redacts_unless_turned_off() {
        for (redact_config, is_on) in [("{}", true), (r#"{ "redactConfig": false }"#, false)] {
            let mut options: Value = serde_json::from_str(redact_config).unwrap();
            options["investigationProvider"] = json!({ "provider": "claude", "apiKey": "key" });
            let checked_options = CheckedOptions::parse(&options.to_string()).ok().unwrap();
            assert_eq!(checked_options.options.redact_config.is_some(), is_on);
        }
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
                json!({ "investigationTools": [{ "name": "trypatch_builtin_wait", "description": "Waits." }] }),
                "The investigation tool name trypatch_builtin_wait can't start with trypatch_builtin_",
            ),
            (
                json!({ "mcpServers": [{ "name": "my db" }] }),
                "The MCP server name my db can only have the characters a-z, A-Z, 0-9, _ and -",
            ),
            (
                json!({ "redactConfig": { "disable": ["emial"] } }),
                "There is no redaction detector or tag named emial",
            ),
            (
                json!({ "redactConfig": { "patterns": [{ "id": "email", "pattern": "@" }] } }),
                "A redaction pattern can't be named email, like a bundled detector or tag",
            ),
            (
                json!({ "redactConfig": { "patterns": [{ "id": "order_id", "pattern": "[" }] } }),
                "Invalid redaction pattern: flare-redact: detector \"order_id\": unterminated character class",
            ),
            (
                json!({ "memory": { "confirmationsRequired": 0 } }),
                "Memory needs at least one confirmation",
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
