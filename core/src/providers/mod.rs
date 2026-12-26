//! Writes requests in a provider's format and reads the replies, both with rig.
mod claude;
mod claude_schema;
mod openai;
mod retry;

pub use retry::delay_before_retry;

use crate::json_text::replace_half_characters;
use crate::options::ProviderOptions;
use crate::steps::HttpRequest;
use http::HeaderMap;
use rig_core::completion::{AssistantContent, CompletionRequest, FinishReason, Message};
use rig_core::providers::anthropic::wire::Messages;
use rig_core::providers::openai::wire::OpenAiWire;
use rig_core::structured_output::json_in_text;
use rig_core::wire::{Body, Encoded, Mode, Wire, WireFrame, decode_reply};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;

/// `None` when the schema has to go in the prompt, because the provider can't use it.
pub fn to_enforceable_schema(provider: &ProviderOptions, schema: &Value) -> Option<Value> {
    match provider {
        ProviderOptions::Claude(_) => claude_schema::to_enforceable_schema(schema),
        ProviderOptions::OpenAi(_) => Some(schema.clone()),
        ProviderOptions::OpenAiCompatible(options) => {
            options.supports_structured_outputs.then(|| schema.clone())
        }
    }
}

/// Finds mistakes such as a line break in the API key before the first investigation does.
pub fn check_requests_can_be_written(provider: &ProviderOptions) -> Result<(), String> {
    ModelRequest::new(provider, "", String::new(), None)
        .to_http_request()
        .map(|_| ())
        .map_err(|error| format!("Invalid provider options: {error}"))
}

#[expect(
    clippy::large_enum_variant,
    reason = "each investigation creates only one"
)]
enum ProviderFormat {
    Claude(Messages),
    OpenAi(OpenAiWire),
}

pub struct ModelRequest {
    format: ProviderFormat,
    request: CompletionRequest,
    /// Added to rig's own headers, or replacing them.
    additional_headers: HashMap<String, String>,
}

impl ModelRequest {
    pub fn new(
        provider: &ProviderOptions,
        system_prompt: &str,
        user_prompt: String,
        enforced_schema: Option<Value>,
    ) -> Self {
        let mut request = CompletionRequest::new(Message::user(user_prompt));
        let system_message = Arc::new(Message::system(system_prompt));
        request.chat_history.insert(0, system_message);
        let (format, additional_headers) = match provider {
            ProviderOptions::Claude(options) => {
                claude::set_max_tokens_and_schema(&mut request, options, enforced_schema);
                let format = ProviderFormat::Claude(claude::build_format(options));
                (format, HashMap::new())
            }
            ProviderOptions::OpenAi(options) => {
                openai::set_max_tokens_and_schema(&mut request, options, enforced_schema);
                let format = ProviderFormat::OpenAi(openai::build_format(options));
                (format, openai::build_account_headers(options))
            }
            ProviderOptions::OpenAiCompatible(options) => {
                openai::set_compatible_max_tokens_and_schema(
                    &mut request,
                    options,
                    enforced_schema,
                );
                let format = ProviderFormat::OpenAi(openai::build_compatible_format(options));
                (format, options.headers.clone())
            }
        };
        Self {
            format,
            request,
            additional_headers,
        }
    }

    pub fn to_http_request(&self) -> Result<HttpRequest, String> {
        let request = self.request.clone();
        let encoded = match &self.format {
            ProviderFormat::Claude(format) => format.encode(request, Mode::Unary),
            ProviderFormat::OpenAi(format) => format.encode(request, Mode::Unary),
        };
        let mut encoded = encoded.map_err(|error| error.to_string())?;
        let additional_headers =
            HeaderMap::try_from(&self.additional_headers).map_err(|error| error.to_string())?;
        encoded.request.headers_mut().extend(additional_headers);
        write_http_request(encoded)
    }

    pub fn read_answer(&self, reply_body: &str) -> Result<Value, String> {
        let frames = [WireFrame::Bytes(reply_body.as_bytes().to_vec())];
        let reply = match &self.format {
            ProviderFormat::Claude(format) => {
                decode_reply(format, &self.request, Mode::Unary, frames)
            }
            ProviderFormat::OpenAi(format) => {
                decode_reply(format, &self.request, Mode::Unary, frames)
            }
        };
        let reply =
            reply.map_err(|error| format!("The provider's reply can't be used: {error}"))?;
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
