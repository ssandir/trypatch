//! Asks the model, runs the tools it calls and returns its answer.
pub mod built_in_tools;
mod mcp;
pub mod redaction;
mod tools;

use crate::options::Options;
use crate::providers::{
    ModelConversation, ModelReply, ModelToolCall, delay_before_retry, to_enforceable_schema,
};
use crate::steps::stepped_investigation::LanguageLibrary;
use crate::steps::{HttpReply, HttpRequest};
use chrono::{DateTime, Utc};
use redaction::ConversationRedactor;
use serde_json::{Value, json};
use tools::{offer_tools, run_tools};

const SHOWN_ERROR_BODY_CHARACTERS: usize = 500;

/// The model's answer after any tool calls. It can still break `answer_schema` when the provider can't enforce it.
pub async fn ask_model(
    library: &LanguageLibrary,
    options: &Options,
    system_prompt: &str,
    user_prompt: &str,
    answer_schema: &Value,
    call_failed_at: DateTime<Utc>,
) -> Result<Value, String> {
    let provider = &options.investigation_provider;
    let enforced_schema = to_enforceable_schema(provider, answer_schema);
    let mut redactor = ConversationRedactor::new(options.redact_config.as_ref())?;
    let system_prompt = redactor.redact_text(system_prompt)?;
    let user_prompt = redactor.redact_text(user_prompt)?;
    let user_prompt = match enforced_schema {
        Some(_) => user_prompt,
        None => format!("{user_prompt}\n\nReturn JSON matching this schema:\n{answer_schema:#}"),
    };
    let offered_tools = offer_tools(library, options).await?;
    let mut model_conversation = ModelConversation::new(
        provider,
        &system_prompt,
        user_prompt,
        offered_tools.iter().map(|tool| &tool.definition),
        enforced_schema,
    )?;
    let mut tool_iterations = 0;
    loop {
        let reply_body = send(library, model_conversation.to_http_request()?).await?;
        let tool_calls = match model_conversation.read_reply(&reply_body)? {
            ModelReply::Answer(answer) => {
                let answer = redactor.restore_value(answer)?;
                return Ok(write_whole_numbers_as_integers(answer));
            }
            ModelReply::ToolCalls(tool_calls) => tool_calls,
        };
        if provider.max_tool_iterations() == Some(tool_iterations) {
            return Err(format!(
                "The model gave no answer within {tool_iterations} rounds of tool calls"
            ));
        }
        tool_iterations += 1;
        let tool_calls = tool_calls.into_iter().map(|call| {
            let input = redactor.restore_value(call.input)?;
            Ok(ModelToolCall {
                input: write_whole_numbers_as_integers(input),
                ..call
            })
        });
        let tool_calls = tool_calls.collect::<Result<_, String>>()?;
        let tool_replies = run_tools(
            library,
            &offered_tools,
            tool_calls,
            call_failed_at,
            &mut redactor,
        )
        .await?
        .into_iter();
        let redacted_replies = tool_replies.map(|reply| redactor.redact_tool_reply(reply));
        model_conversation.add_tool_replies(redacted_replies.collect::<Result<_, _>>()?);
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

/// A model can write 5 as `5.0`, which JavaScript reads as 5 but Python as a different type.
fn write_whole_numbers_as_integers(value: Value) -> Value {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(float) if number.is_f64() && is_exact_whole_number(float) => json!(float as i64),
            _ => Value::Number(number),
        },
        Value::Array(items) => items
            .into_iter()
            .map(write_whole_numbers_as_integers)
            .collect(),
        Value::Object(entries) => entries
            .into_iter()
            .map(|(key, entry)| (key, write_whole_numbers_as_integers(entry)))
            .collect(),
        other => other,
    }
}

fn is_exact_whole_number(float: f64) -> bool {
    const LARGEST_EXACT_INTEGER: f64 = 9_007_199_254_740_991.0;
    float.fract() == 0.0 && float.abs() <= LARGEST_EXACT_INTEGER
}
