//! A decorated function's options, named as in the JavaScript library.
use serde::de::Error;
use serde::{Deserialize, Deserializer};
use serde_json::Value;
use std::collections::HashMap;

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
