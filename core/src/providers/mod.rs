//! Writes requests in a provider's format and reads the replies, both with rig.
mod claude_schema;

pub use claude_schema::to_enforceable_schema;

use crate::json_text::replace_half_characters;
use crate::options::ProviderOptions;
use crate::steps::HttpRequest;
use rig_core::completion::{AssistantContent, CompletionRequest, FinishReason, Message};
use rig_core::providers::anthropic::wire::{AnthropicConfig, Messages};
use rig_core::structured_output::json_in_text;
use rig_core::wire::{Body, Encoded, Mode, Wire, WireFrame, decode_reply};
use serde_json::{Value, json};
use std::sync::Arc;

const DEFAULT_CLAUDE_MODEL: &str = "claude-sonnet-5";
/// Claude needs a limit, and rig only knows it for some models. Every current model can write this much.
const DEFAULT_CLAUDE_MAX_TOKENS: u64 = 64_000;

pub struct ModelRequest {
    format: Messages,
    request: CompletionRequest,
}

impl ModelRequest {
    pub fn new(
        ProviderOptions::Claude(options): &ProviderOptions,
        system_prompt: &str,
        user_prompt: String,
        enforced_schema: Option<Value>,
    ) -> Self {
        let mut config = AnthropicConfig::new(options.api_key.as_str());
        if let Some(base_url) = &options.base_url {
            config = config.with_base_url(base_url);
        }
        if let Some(api_version) = &options.api_version {
            config = config.with_version(api_version);
        }
        let mut request = CompletionRequest::new(Message::user(user_prompt));
        let system_message = Arc::new(Message::system(system_prompt));
        request.chat_history.insert(0, system_message);
        request.max_tokens = Some(options.max_tokens.unwrap_or(DEFAULT_CLAUDE_MAX_TOKENS));
        // rig's own schema option requires every property, so the model would invent values for optional ones.
        request.additional_params = enforced_schema.map(
            |schema| json!({ "output_config": { "format": { "type": "json_schema", "schema": schema } } }),
        );
        Self {
            format: config.completion(options.model.as_deref().unwrap_or(DEFAULT_CLAUDE_MODEL)),
            request,
        }
    }

    pub fn to_http_request(&self) -> Result<HttpRequest, String> {
        let encoded = self.format.encode(self.request.clone(), Mode::Unary);
        write_http_request(encoded.map_err(|error| error.to_string())?)
    }

    pub fn read_answer(&self, reply_body: &str) -> Result<Value, String> {
        let frame = WireFrame::Bytes(reply_body.as_bytes().to_vec());
        let reply = decode_reply(&self.format, &self.request, Mode::Unary, [frame])
            .map_err(|error| format!("The provider's reply can't be used: {error}"))?;
        // Text that ends for any other reason can be incomplete, even when it's valid JSON.
        match reply.finish_reason() {
            Some(FinishReason::Stop) => {
                let texts = reply.choice.iter().filter_map(AssistantContent::as_text);
                let answer_text: String = texts.collect();
                // Finds the JSON between other text too, which models write when nothing enforces the schema.
                json_in_text(&replace_half_characters(&answer_text))
                    .map_err(|error| format!("The model's answer isn't valid JSON: {error}"))
            }
            Some(reason) => Err(reason.no_answer_message()),
            None => Err("The provider's reply doesn't say why the model stopped".to_owned()),
        }
    }
}

fn write_http_request(encoded: Encoded) -> Result<HttpRequest, String> {
    let (parts, body) = encoded.request.into_parts();
    let Body::Bytes(body) = body else {
        return Err("rig wrote a request that isn't JSON".to_owned());
    };
    let mut headers = Vec::new();
    for (name, value) in &parts.headers {
        let value = value.to_str().map_err(|error| error.to_string())?;
        headers.push((name.to_string(), value.to_owned()));
    }
    Ok(HttpRequest {
        method: parts.method.to_string(),
        url: parts.uri.to_string(),
        headers,
        body: String::from_utf8(body).map_err(|error| error.to_string())?,
    })
}
