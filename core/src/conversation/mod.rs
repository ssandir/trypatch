//! Asks the model, runs the tools it calls and returns its answers.
pub mod built_in_tools;
mod mcp;
pub mod redaction;
pub mod tools;

use crate::options::{Options, ProviderOptions};
use crate::providers::{
    ModelMessageHistory, ModelReply, ModelToolCall, delay_before_retry, to_enforceable_schema,
};
use crate::shared::json::write_whole_numbers_as_integers;
use crate::steps::stepped_investigation::LanguageLibrary;
use crate::steps::{HttpReply, HttpRequest};
use redaction::ConversationRedactor;
use serde_json::Value;
use tools::Toolset;

const SHOWN_ERROR_BODY_CHARACTERS: usize = 500;

/// Questions to the model that share their history, tools and redacted values.
pub struct Conversation<'a> {
    library: &'a LanguageLibrary,
    provider: &'a ProviderOptions,
    pub redactor: ConversationRedactor,
    toolset: &'a Toolset<'a>,
    model_message_history: ModelMessageHistory<'a>,
}

impl<'a> Conversation<'a> {
    /// Asks the library to connect the MCP servers. The model gets nothing before the first question.
    pub async fn start(
        library: &'a LanguageLibrary,
        options: &'a Options,
        system_prompt: &str,
        toolset: &'a Toolset<'a>,
    ) -> Result<Self, String> {
        let provider = &options.investigation_provider;
        let mut redactor = ConversationRedactor::new(options.redact_config.as_ref())?;
        let system_prompt = redactor.redact_text(system_prompt)?;
        let offered_tools = toolset.get_or_connect_offered_tools().await?.iter();
        let tool_definitions = offered_tools.map(|tool| &tool.definition);
        let model_message_history =
            ModelMessageHistory::new(provider, &system_prompt, tool_definitions)?;
        Ok(Self {
            library,
            provider,
            redactor,
            toolset,
            model_message_history,
        })
    }

    /// The model's answer after any tool calls. It can still break `answer_schema` when the provider can't enforce it.
    pub async fn ask_model(
        &mut self,
        user_prompt: &str,
        answer_schema: &Value,
    ) -> Result<Value, String> {
        let enforced_schema = to_enforceable_schema(self.provider, answer_schema);
        let user_prompt = self.redactor.redact_text(user_prompt)?;
        let user_prompt = match enforced_schema {
            Some(_) => user_prompt,
            None => {
                format!("{user_prompt}\n\nReturn JSON matching this schema:\n{answer_schema:#}")
            }
        };
        self.model_message_history
            .add_user_prompt(user_prompt, enforced_schema);
        let mut tool_iterations = 0;
        loop {
            let request = self.model_message_history.to_http_request()?;
            let reply_body = send(self.library, request).await?;
            let tool_calls = match self.model_message_history.read_reply(&reply_body)? {
                ModelReply::Answer(answer) => {
                    let answer = self.redactor.restore_value(answer)?;
                    return Ok(write_whole_numbers_as_integers(answer));
                }
                ModelReply::ToolCalls(tool_calls) => tool_calls,
            };
            if self.provider.max_tool_iterations() == Some(tool_iterations) {
                return Err(format!(
                    "The model gave no answer within {tool_iterations} rounds of tool calls"
                ));
            }
            tool_iterations += 1;
            self.answer_tool_calls(tool_calls).await?;
        }
    }

    async fn answer_tool_calls(&mut self, tool_calls: Vec<ModelToolCall>) -> Result<(), String> {
        let tool_calls = tool_calls.into_iter().map(|call| {
            let input = self.redactor.restore_value(call.input)?;
            Ok(ModelToolCall {
                input: write_whole_numbers_as_integers(input),
                ..call
            })
        });
        let tool_calls = tool_calls.collect::<Result<_, String>>()?;
        let tool_replies = self
            .toolset
            .run(tool_calls, &mut self.redactor)
            .await?
            .into_iter();
        let redacted_replies = tool_replies.map(|reply| self.redactor.redact_tool_reply(reply));
        self.model_message_history
            .add_tool_replies(redacted_replies.collect::<Result<_, _>>()?);
        Ok(())
    }
}

async fn send(library: &LanguageLibrary, request: HttpRequest) -> Result<String, String> {
    let mut retries_made = 0;
    loop {
        let failed_reply = match library.send_http_request(request.clone()).await? {
            HttpReply::Response {
                status: 200..=299,
                body,
                ..
            } => return Ok(body),
            failed_reply => failed_reply,
        };
        let Some(delay) = delay_before_retry(&failed_reply, retries_made) else {
            return Err(describe_failure(&failed_reply));
        };
        library.wait(delay).await?;
        retries_made += 1;
    }
}

fn describe_failure(failed_reply: &HttpReply) -> String {
    match failed_reply {
        HttpReply::Response { status, body, .. } => {
            let shown_body: String = body.chars().take(SHOWN_ERROR_BODY_CHARACTERS).collect();
            format!("The provider answered with HTTP {status}: {shown_body}")
        }
        HttpReply::NoResponse(reason) => format!("The provider didn't answer: {reason}"),
    }
}
