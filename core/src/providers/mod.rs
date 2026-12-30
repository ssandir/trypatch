//! Writes requests in a provider's format and reads the replies, both with rig.
mod claude;
mod claude_schema;
mod openai;
mod retry;

pub use retry::delay_before_retry;

use crate::options::{InvestigationTool, ProviderOptions};
use crate::shared::json::replace_half_characters;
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
    ModelMessageHistory::new(provider, "", &[])
        .and_then(|mut history| {
            history.add_user_prompt(String::new(), None);
            history.to_http_request()
        })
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

pub struct ModelMessageHistory<'a> {
    provider: &'a ProviderOptions,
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

impl<'a> ModelMessageHistory<'a> {
    pub fn new<'tool>(
        provider: &'a ProviderOptions,
        system_prompt: &str,
        tools: impl IntoIterator<Item = &'tool InvestigationTool>,
    ) -> Result<Self, String> {
        let mut request = CompletionRequest::new(Message::system(system_prompt));
        for tool in tools {
            request.tools.push(Arc::new(define_tool(tool)?));
        }
        let (format, additional_headers) = match provider {
            ProviderOptions::Claude(options) => {
                let format = ProviderFormat::Claude(claude::build_format(options));
                (format, HashMap::new())
            }
            ProviderOptions::OpenAi(options) => {
                let format = ProviderFormat::OpenAi(openai::build_format(options));
                (format, openai::build_account_headers(options))
            }
            ProviderOptions::OpenAiCompatible(options) => {
                let format = ProviderFormat::OpenAi(openai::build_compatible_format(options));
                (format, options.headers.clone())
            }
        };
        Ok(Self {
            provider,
            format,
            request,
            additional_headers,
            unanswered_tool_calls: Vec::new(),
        })
    }

    /// The schema holds until the next prompt, which can come with a different one.
    pub fn add_user_prompt(&mut self, user_prompt: String, enforced_schema: Option<Value>) {
        let request = &mut self.request;
        request
            .chat_history
            .push(Arc::new(Message::user(user_prompt)));
        match self.provider {
            ProviderOptions::Claude(options) => {
                claude::set_max_tokens_and_schema(request, options, enforced_schema);
            }
            ProviderOptions::OpenAi(options) => {
                openai::set_max_tokens_and_schema(request, options, enforced_schema);
            }
            ProviderOptions::OpenAiCompatible(options) => {
                openai::set_compatible_max_tokens_and_schema(request, options, enforced_schema);
            }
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
                let answer_text = replace_half_characters(&answer_text);
                // Models write text around the JSON when nothing enforces the schema. Every answer is an object, and a `[`
                // before it can be from a redacted value's placeholder.
                let json_start = answer_text.find('{').unwrap_or_default();
                let answer = json_in_text(&answer_text[json_start..])
                    .map_err(|error| format!("The model's answer isn't valid JSON: {error}"))?;
                self.request
                    .chat_history
                    .extend(reply.message().map(Arc::new));
                Ok(ModelReply::Answer(answer))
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

#[cfg(test)]
mod tests {
    use super::*;

    fn text_reply(provider: &ProviderOptions, text: &str) -> String {
        let reply = match provider {
            ProviderOptions::Claude(_) => json!({
                "id": "msg_1",
                "type": "message",
                "role": "assistant",
                "model": "model",
                "content": [{ "type": "text", "text": text }],
                "stop_reason": "end_turn",
                "stop_sequence": null,
                "usage": { "input_tokens": 1, "output_tokens": 1 },
            }),
            ProviderOptions::OpenAi(_) => json!({
                "id": "resp_1",
                "object": "response",
                "created_at": 1,
                "status": "completed",
                "model": "model",
                "output": [{
                    "id": "msg_1",
                    "type": "message",
                    "role": "assistant",
                    "status": "completed",
                    "content": [{ "type": "output_text", "text": text, "annotations": [] }],
                }],
                "usage": { "input_tokens": 1, "output_tokens": 1, "total_tokens": 2 },
            }),
            ProviderOptions::OpenAiCompatible(_) => json!({
                "id": "chat_1",
                "object": "chat.completion",
                "created": 1,
                "model": "model",
                "choices": [{
                    "index": 0,
                    "message": { "role": "assistant", "content": text },
                    "finish_reason": "stop",
                }],
                "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 },
            }),
        };
        reply.to_string()
    }

    #[test]
    fn sends_a_later_question_with_the_history_and_only_its_own_schema() {
        for provider in [
            json!({ "provider": "claude", "apiKey": "key" }),
            json!({ "provider": "openai", "apiKey": "key" }),
            json!({
                "provider": "openai-compatible",
                "baseURL": "https://example.com/v1",
                "model": "model",
                "supportsStructuredOutputs": true,
            }),
        ] {
            let provider: ProviderOptions = serde_json::from_value(provider).unwrap();
            let mut history = ModelMessageHistory::new(&provider, "System", &[]).unwrap();
            let first_schema = json!({ "type": "object", "description": "First schema" });
            history.add_user_prompt("First question".to_owned(), Some(first_schema));
            let reply = text_reply(&provider, r#"{ "text": "First answer" }"#);
            history.read_reply(&reply).unwrap();
            let second_schema = json!({ "type": "object", "description": "Second schema" });
            history.add_user_prompt("Second question".to_owned(), Some(second_schema));

            let body = history.to_http_request().unwrap().body;
            let first_question = body.find("First question").unwrap();
            let first_answer = body.find("First answer").unwrap();
            let second_question = body.find("Second question").unwrap();
            assert!(first_question < first_answer && first_answer < second_question);
            assert!(body.contains("Second schema") && !body.contains("First schema"));
        }
    }
}
