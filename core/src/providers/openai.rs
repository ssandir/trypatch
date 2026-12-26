//! What only requests to OpenAI and services with an OpenAI-compatible API need.
use crate::options::{OpenAiCompatibleOptions, OpenAiOptions};
use rig_core::completion::CompletionRequest;
use rig_core::providers::openai::wire::{Auth, BodyRewrite, OpenAIConfig, OpenAiWire, Route};
use serde_json::{Value, json};
use std::collections::HashMap;

const DEFAULT_OPENAI_MODEL: &str = "gpt-5.5";

pub fn build_format(options: &OpenAiOptions) -> OpenAiWire {
    let mut config = OpenAIConfig::new(options.api_key.as_str()).with_route(Route::Responses);
    if let Some(base_url) = &options.base_url {
        config = config.with_base_url(base_url);
    }
    OpenAiWire::new(
        config,
        options.model.as_deref().unwrap_or(DEFAULT_OPENAI_MODEL),
    )
}

pub fn set_max_tokens_and_schema(
    request: &mut CompletionRequest,
    options: &OpenAiOptions,
    schema: Option<Value>,
) {
    request.max_tokens = options.max_tokens;
    request.additional_params = schema.map(|schema| {
        let mut format = build_named_schema(schema);
        format["type"] = json!("json_schema");
        json!({ "text": { "format": format } })
    });
}

pub fn build_account_headers(options: &OpenAiOptions) -> HashMap<String, String> {
    let account = [
        ("openai-organization", &options.organization),
        ("openai-project", &options.project),
    ];
    let headers = account.into_iter();
    headers
        .filter_map(|(name, value)| Some((name.to_owned(), value.clone()?)))
        .collect()
}

pub fn build_compatible_format(options: &OpenAiCompatibleOptions) -> OpenAiWire {
    let api_key = options.api_key.as_deref().unwrap_or_default();
    let mut config = OpenAIConfig::new(api_key)
        .with_auth(Auth::OptionalBearer)
        .with_base_url(&options.base_url)
        .with_route(Route::Chat);
    // rig writes the system prompt as a list of parts, which not every service reads. What it does for Perplexity is
    // write it as plain text.
    config.dialect.quirks.rewrite = BodyRewrite::Perplexity;
    OpenAiWire::new(config, &options.model)
}

pub fn set_compatible_max_tokens_and_schema(
    request: &mut CompletionRequest,
    options: &OpenAiCompatibleOptions,
    schema: Option<Value>,
) {
    request.max_tokens = options.max_tokens;
    let response_format = match schema {
        Some(schema) => json!({ "type": "json_schema", "json_schema": build_named_schema(schema) }),
        None => json!({ "type": "json_object" }),
    };
    request.additional_params = Some(json!({ "response_format": response_format }));
}

/// Strict mode rejects schemas with optional properties or objects with any keys, so it's off.
fn build_named_schema(schema: Value) -> Value {
    json!({ "name": "answer", "strict": false, "schema": schema })
}
