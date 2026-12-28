//! Writes requests in a provider's format and reads the replies, both with rig.
mod claude;
mod claude_schema;
mod openai;
mod retry;

pub use retry::delay_before_retry;

use crate::json_text::replace_half_characters;
use crate::options::{InvestigationTool, ProviderOptions};
use crate::steps::{HttpRequest, ToolReply};
use http::HeaderMap;
use rig_core::completion::{
    AssistantContent, CompletionRequest, FinishReason, Message, ToolDefinition,
};
use rig_core::message::{self, ToolName, ToolResult, ToolResultContent};
use rig_core::providers::anthropic::wire::Messages;
use rig_core::providers::openai::wire::OpenAiWire;
use rig_core::structured_output::json_in_text;
use rig_core::wire::{Body, Encoded, Mode, Wire, WireFrame, decode_reply};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;

/// OpenAI rejects longer names.
pub const LONGEST_TOOL_NAME: usize = 64;

/// OpenAI rejects a request when a tool's name has any other character.
pub fn is_allowed_in_tool_name(character: char) -> bool {
    character.is_ascii_alphanumeric() || "_-".contains(character)
}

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
    ModelConversation::new(provider, "", String::new(), &[], None)
        .and_then(|conversation| conversation.to_http_request())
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

pub struct ModelConversation {
    format: ProviderFormat,
    request: CompletionRequest,
    /// Added to rig's own headers, or replacing them.
    additional_headers: HashMap<String, String>,
    /// From the last reply, with the ids the provider needs to match their results.
    unanswered_tool_calls: Vec<message::ToolCall>,
}

pub enum ModelReply {
    Answer(Value),
    ToolCalls(Vec<ModelToolCall>),
}

pub struct ModelToolCall {
    pub name: String,
    pub input: Value,
}

impl ModelConversation {
    pub fn new<'a>(
        provider: &ProviderOptions,
        system_prompt: &str,
        user_prompt: String,
        tools: impl IntoIterator<Item = &'a InvestigationTool>,
        enforced_schema: Option<Value>,
    ) -> Result<Self, String> {
        let mut request = CompletionRequest::new(Message::user(user_prompt));
        for tool in tools {
            request.tools.push(Arc::new(define_tool(tool)?));
        }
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
        Ok(Self {
            format,
            request,
            additional_headers,
            unanswered_tool_calls: Vec::new(),
        })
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

    pub fn read_reply(&mut self, reply_body: &str) -> Result<ModelReply, String> {
        let reply_body = replace_half_characters(reply_body).into_owned();
        let frames = [WireFrame::Bytes(reply_body.into_bytes())];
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
        // A reply that ends for any other reason can be incomplete, even when it's valid JSON.
        match reply.finish_reason() {
            Some(FinishReason::Stop) => {
                let texts = reply.choice.iter().filter_map(AssistantContent::as_text);
                let answer_text: String = texts.collect();
                // Finds the JSON between other text too, which models write when nothing enforces the schema.
                json_in_text(&replace_half_characters(&answer_text))
                    .map(ModelReply::Answer)
                    .map_err(|error| format!("The model's answer isn't valid JSON: {error}"))
            }
            Some(FinishReason::ToolCalls) if reply.tool_calls().next().is_some() => {
                self.request
                    .chat_history
                    .extend(reply.message().map(Arc::new));
                self.unanswered_tool_calls = reply.tool_calls().cloned().collect();
                let tool_calls = self.unanswered_tool_calls.iter().map(to_tool_call);
                Ok(ModelReply::ToolCalls(tool_calls.collect()))
            }
            Some(reason) => Err(reason.no_answer_message()),
            None => Err("The provider's reply doesn't say why the model stopped".to_owned()),
        }
    }

    /// Takes one reply for each tool call of the last [`ModelReply`], in the same order.
    pub fn add_tool_replies(&mut self, replies: Vec<ToolReply>) {
        let calls = self.unanswered_tool_calls.drain(..);
        let results = calls
            .zip(replies)
            .map(|(call, reply)| to_tool_result(&call, reply));
        let message = Message::tool_results(results.collect());
        self.request.chat_history.push(Arc::new(message));
    }
}

fn define_tool(tool: &InvestigationTool) -> Result<ToolDefinition, String> {
    let name = ToolName::try_from(tool.name.as_str()).map_err(|error| error.to_string())?;
    // Providers require an object schema, also from a tool without parameters, and OpenAI requires its `properties`.
    let no_parameters = || json!({ "type": "object" });
    let mut parameters = tool.parameters.clone().unwrap_or_else(no_parameters);
    if let Some(schema) = parameters.as_object_mut() {
        schema.entry("properties").or_insert_with(|| json!({}));
    }
    Ok(ToolDefinition::new(name, &tool.description, parameters))
}

fn to_tool_call(call: &message::ToolCall) -> ModelToolCall {
    // rig repairs an input that isn't valid JSON, but the tool shouldn't run with a guess.
    let input = match &call.function.invalid_arguments {
        Some(invalid_input) => Value::String(invalid_input.clone()),
        None => call.function.arguments_value(),
    };
    ModelToolCall {
        name: call.function.name.to_string(),
        input,
    }
}

fn to_tool_result(call: &message::ToolCall, reply: ToolReply) -> ToolResult {
    let is_error = matches!(reply, ToolReply::Error(_));
    let content = match reply {
        ToolReply::Output(Value::String(text)) | ToolReply::Error(text) => {
            ToolResultContent::text(text)
        }
        ToolReply::Output(value) => ToolResultContent::Json { value },
    };
    ToolResult {
        is_error,
        ..call.result(vec![content])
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
