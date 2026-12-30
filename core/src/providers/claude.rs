//! What only Claude's requests need.
use crate::options::ClaudeOptions;
use rig_core::completion::CompletionRequest;
use rig_core::providers::anthropic::wire::{AnthropicConfig, Messages, ToolInputStreaming};
use serde_json::{Value, json};

const DEFAULT_CLAUDE_MODEL: &str = "claude-sonnet-5";
/// Claude needs a limit, and rig only knows it for some models. Every current model can write this much.
const DEFAULT_CLAUDE_MAX_TOKENS: u64 = 64_000;

pub fn build_format(options: &ClaudeOptions) -> Messages {
    let mut config = AnthropicConfig::new(options.api_key.as_str());
    if let Some(base_url) = &options.base_url {
        config = config.with_base_url(base_url);
    }
    if let Some(api_version) = &options.api_version {
        config = config.with_version(api_version);
    }
    let model = options.model.as_deref().unwrap_or(DEFAULT_CLAUDE_MODEL);
    // Replies are never streamed, and a proxy might not know the field rig adds for it.
    config
        .completion(model)
        .with_tool_input_streaming(ToolInputStreaming::Off)
}

pub fn set_max_tokens_and_schema(
    request: &mut CompletionRequest,
    options: &ClaudeOptions,
    enforced_schema: Option<Value>,
) {
    request.max_tokens = Some(options.max_tokens.unwrap_or(DEFAULT_CLAUDE_MAX_TOKENS));
    // rig's own schema option requires every property, so the model would invent values for optional ones.
    request.additional_params = enforced_schema.map(
        |schema| json!({ "output_config": { "format": { "type": "json_schema", "schema": schema } } }),
    );
}
