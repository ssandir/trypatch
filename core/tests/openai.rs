//! What a language library gets from the core for a function that uses OpenAI or a compatible service.
#![allow(clippy::unwrap_used)]
use serde_json::{Value, json};
use trypatch_core::api::{DecoratedFunction, Investigation};

fn start_investigation(provider: Value) -> Investigation {
    let options = json!({
        "investigationProvider": provider,
        "resultSchema": prices_by_product(),
        "investigationTools": [{ "name": "look_up", "description": "Looks up a product." }],
        "investigationBehavior": { "systemPrompt": "You are careful." },
    });
    let failed_call = json!({
        "userPrompt": "What are the prices?",
        "functionKind": "function",
        "functionName": "getPrices",
        "startedAt": "2026-12-24T10:00:00.000Z",
        "durationMs": 12,
        "arguments": "[]",
        "error": "Error: 429",
    });
    let function = DecoratedFunction::new(&options.to_string()).unwrap();
    function
        .start_investigation(&failed_call.to_string())
        .unwrap()
}

/// Strict mode would reject this schema.
fn prices_by_product() -> Value {
    json!({ "type": "object", "additionalProperties": { "type": "number", "description": "Price by product." } })
}

/// Replies to the limiter steps itself, because most tests aren't about them.
fn next_step(investigation: &mut Investigation, reply: Option<Value>) -> Value {
    let mut reply_json = reply.map(|reply| reply.to_string());
    loop {
        let step = investigation.next_step(reply_json.as_deref());
        let step: Value = serde_json::from_str(&step).unwrap();
        if step["type"] != "acquireLimiterSlot" && step["type"] != "releaseLimiterSlot" {
            return step;
        }
        reply_json = Some("null".to_owned());
    }
}

fn first_request(provider: Value) -> Value {
    next_step(&mut start_investigation(provider), None)
}

fn sent_body(request_step: &Value) -> Value {
    serde_json::from_str(request_step["body"].as_str().unwrap()).unwrap()
}

fn sent_headers<'a>(request_step: &'a Value, name: &str) -> Vec<&'a Value> {
    let headers = request_step["headers"].as_array().unwrap().iter();
    headers
        .filter(|header| header[0] == name)
        .map(|header| &header[1])
        .collect()
}

fn chat_reply(message: Value, finish_reason: &str) -> Value {
    let body = json!({
        "id": "chatcmpl-1",
        "object": "chat.completion",
        "created": 1,
        "model": "llama",
        "choices": [{ "index": 0, "message": message, "finish_reason": finish_reason }],
    });
    json!({ "response": { "status": 200, "headers": [], "body": body.to_string() } })
}

#[test]
fn asks_openai_with_the_configured_options() {
    let request = first_request(json!({
        "provider": "openai",
        "apiKey": "key",
        "model": "some-model",
        "baseURL": "https://proxy.example.com/v1/",
        "organization": "org",
        "project": "proj",
        "maxTokens": 100,
    }));
    assert_eq!(request["url"], "https://proxy.example.com/v1/responses");
    assert_eq!(sent_headers(&request, "authorization"), ["Bearer key"]);
    assert_eq!(sent_headers(&request, "openai-organization"), ["org"]);
    assert_eq!(sent_headers(&request, "openai-project"), ["proj"]);
    let body = sent_body(&request);
    assert_eq!(body["model"], "some-model");
    assert_eq!(body["max_output_tokens"], 100);
    assert_eq!(body["instructions"], "You are careful.");
    assert!(body["input"].to_string().contains("What are the prices?"));
    let format = &body["text"]["format"];
    assert_eq!(format["type"], "json_schema");
    assert_eq!(format["strict"], false);
    let result = &format["schema"]["properties"]["outcome"]["anyOf"][0]["properties"]["result"];
    assert_eq!(result, &prices_by_product());
}

#[test]
fn sends_the_schema_in_the_prompt_unless_the_compatible_service_supports_it() {
    let request = first_request(json!({
        "provider": "openai-compatible",
        "baseURL": "http://localhost:11434/v1",
        "model": "llama",
    }));
    assert_eq!(request["url"], "http://localhost:11434/v1/chat/completions");
    assert!(sent_headers(&request, "authorization").is_empty());
    let body = sent_body(&request);
    assert_eq!(body["model"], "llama");
    assert_eq!(body["response_format"], json!({ "type": "json_object" }));
    assert_eq!(body["messages"][0]["content"], "You are careful.");
    let user_prompt = body["messages"][1]["content"].as_str().unwrap();
    assert!(user_prompt.starts_with("What are the prices?"));
    assert!(user_prompt.contains("Price by product."));
}

#[test]
fn asks_a_compatible_service_with_the_configured_options() {
    let request = first_request(json!({
        "provider": "openai-compatible",
        "baseURL": "http://localhost:11434/v1",
        "model": "llama",
        "apiKey": "key",
        "headers": { "Authorization": "Custom", "X-Title": "Shop" },
        "supportsStructuredOutputs": true,
        "maxTokens": 100,
    }));
    assert_eq!(sent_headers(&request, "authorization"), ["Custom"]);
    assert_eq!(sent_headers(&request, "x-title"), ["Shop"]);
    let body = sent_body(&request);
    assert_eq!(body["max_tokens"], 100);
    assert_eq!(body["messages"][1]["content"], "What are the prices?");
    assert_eq!(body["response_format"]["type"], "json_schema");
    let sent_schema = &body["response_format"]["json_schema"];
    assert_eq!(sent_schema["strict"], false);
    assert!(sent_schema.to_string().contains("Price by product."));
}

#[test]
fn reads_only_the_answer_when_the_reply_also_has_thinking() {
    let mut investigation = start_investigation(json!({
        "provider": "openai-compatible",
        "baseURL": "https://api.mistral.ai/v1",
        "model": "magistral",
    }));
    next_step(&mut investigation, None);
    let outcome = json!({ "type": "result", "explanation": "because", "result": { "pen": 4 } });
    let content = json!([
        { "type": "thinking", "thinking": [{ "type": "text", "text": "{ \"pen\": 3 }" }] },
        { "type": "text", "text": json!({ "outcome": outcome }).to_string() },
    ]);
    let message = json!({ "role": "assistant", "content": content });
    let reply = chat_reply(message, "stop");
    let step = next_step(&mut investigation, Some(reply));
    assert_eq!(step["outcome"], outcome, "{step}");
}

#[test]
fn asks_again_instead_of_running_a_tool_with_a_half_written_input() {
    let mut investigation = start_investigation(json!({
        "provider": "openai-compatible",
        "baseURL": "http://localhost:11434/v1",
        "model": "llama",
    }));
    next_step(&mut investigation, None);
    let half_written_input = "{ \"product\": \"pe";
    let call = json!({ "id": "a", "type": "function", "function": { "name": "look_up", "arguments": half_written_input } });
    let message = json!({ "role": "assistant", "content": null, "tool_calls": [call] });
    let next_request = next_step(&mut investigation, Some(chat_reply(message, "tool_calls")));
    assert_eq!(
        sent_body(&next_request)["messages"][3],
        json!({ "role": "tool", "tool_call_id": "a", "content": "The input for look_up isn't a JSON object" })
    );
}
