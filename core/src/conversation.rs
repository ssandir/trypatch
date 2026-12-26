//! Asks the model and reads its answer.
use crate::options::ProviderOptions;
use crate::providers::{ModelRequest, delay_before_retry, to_enforceable_schema};
use crate::steps::stepped_investigation::LanguageLibrary;
use crate::steps::{HttpReply, HttpRequest};
use serde_json::{Value, json};

const SHOWN_ERROR_BODY_CHARACTERS: usize = 500;

/// The model's answer, which can still break `answer_schema` when the provider can't enforce it.
pub async fn ask_model(
    library: &LanguageLibrary,
    provider: &ProviderOptions,
    system_prompt: &str,
    user_prompt: &str,
    answer_schema: &Value,
) -> Result<Value, String> {
    let enforced_schema = to_enforceable_schema(provider, answer_schema);
    let user_prompt = match enforced_schema {
        Some(_) => user_prompt.to_owned(),
        None => format!("{user_prompt}\n\nReturn JSON matching this schema:\n{answer_schema:#}"),
    };
    let model_request = ModelRequest::new(provider, system_prompt, user_prompt, enforced_schema);
    let reply_body = send(library, model_request.to_http_request()?).await?;
    let answer = model_request.read_answer(&reply_body)?;
    Ok(write_whole_numbers_as_integers(answer))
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
