//! What a language library gets from the core for a function that uses Claude.
#![allow(clippy::unwrap_used)]
use serde_json::{Value, json};
use trypatch_core::api::{DecoratedFunction, Investigation};

fn start_investigation(changed_options: Value) -> Investigation {
    let mut options = json!({
        "investigationProvider": { "provider": "claude", "apiKey": "key" },
        "resultSchema": { "type": "number" },
    });
    let changed_options = changed_options.as_object().unwrap().clone();
    options.as_object_mut().unwrap().extend(changed_options);
    let failed_call = json!({
        "userPrompt": "What's the price?",
        "functionKind": "method",
        "functionName": "getQuote",
        "startedAt": "2026-12-24T10:00:00.000Z",
        "durationMs": 12,
        "arguments": "[]",
        "error": "Error: 429",
        "data": { "error": { "status": 429 }, "args": [{ "qty": 3, "email": "joe@example.com" }] },
    });
    let function = DecoratedFunction::new(&options.to_string()).unwrap();
    function
        .start_investigation(&failed_call.to_string())
        .unwrap()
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

fn sent_body(request_step: &Value) -> Value {
    serde_json::from_str(request_step["body"].as_str().unwrap()).unwrap()
}

/// The step after Claude's reply to the first request.
fn step_after(reply: Value) -> Value {
    let mut investigation = start_investigation(json!({}));
    next_step(&mut investigation, None);
    next_step(&mut investigation, Some(reply))
}

fn claude_reply(text: &str, stop_reason: &str) -> Value {
    reply_with(json!([{ "type": "text", "text": text }]), stop_reason)
}

fn reply_with(content: Value, stop_reason: &str) -> Value {
    let body = json!({
        "id": "msg_1",
        "type": "message",
        "role": "assistant",
        "model": "claude-sonnet-5",
        "content": content,
        "stop_reason": stop_reason,
        "stop_sequence": null,
        "usage": { "input_tokens": 1, "output_tokens": 1 },
    });
    json!({ "response": { "status": 200, "headers": [], "body": body.to_string() } })
}

const ANSWER: &str =
    r#"{ "outcome": { "type": "result", "explanation": "because", "result": 4 } }"#;

#[test]
fn asks_claude_with_the_configured_options() {
    let mut investigation = start_investigation(json!({
        "investigationProvider": {
            "provider": "claude",
            "apiKey": "key",
            "model": "claude-opus-5-6",
            "baseURL": "https://proxy.example.com/",
            "apiVersion": "2030-01-01",
            "maxTokens": 100,
        },
        "investigationBehavior": { "systemPrompt": "You are careful." },
    }));
    let step = next_step(&mut investigation, None);
    assert_eq!(step["type"], "sendHttpRequest");
    assert_eq!(step["method"], "POST");
    assert_eq!(step["url"], "https://proxy.example.com/v1/messages");
    let headers = step["headers"].as_array().unwrap();
    for header in [
        json!(["x-api-key", "key"]),
        json!(["anthropic-version", "2030-01-01"]),
        json!(["content-type", "application/json"]),
    ] {
        assert!(headers.contains(&header), "{header} not in {headers:?}");
    }
    let body = sent_body(&step);
    assert_eq!(body["model"], "claude-opus-5-6");
    assert_eq!(body["max_tokens"], 100);
    assert!(body["system"].to_string().contains("You are careful."));
    assert_eq!(body["messages"].as_array().unwrap().len(), 1);
    assert!(
        body["messages"][0]
            .to_string()
            .contains("What's the price?")
    );
    assert_eq!(body["output_config"]["format"]["type"], "json_schema");
}

#[test]
fn offers_only_the_outcomes_the_options_allow() {
    let sku_schema = json!({ "$defs": { "Sku": { "type": "string" } }, "$ref": "#/$defs/Sku" });
    let mut investigation = start_investigation(json!({
        "customErrors": [{ "name": "OutOfStock", "errorParameterSchema": sku_schema }],
        "resultTools": [{ "name": "list_price", "description": "Returns the list price." }],
        "investigationBehavior": { "allowUncertainResult": false },
    }));
    let body = sent_body(&next_step(&mut investigation, None));
    let schema = &body["output_config"]["format"]["schema"];
    let outcomes = &schema["properties"]["outcome"]["anyOf"];
    let offered: Vec<_> = outcomes
        .as_array()
        .unwrap()
        .iter()
        .map(|outcome| outcome["properties"]["type"]["enum"][0].as_str().unwrap())
        .collect();
    assert_eq!(
        offered,
        [
            "error",
            "resultTool",
            "result",
            "cannotDetermine",
            "noApplicableOutcome"
        ]
    );
    let parameter = &outcomes[0]["properties"]["errorSchema"];
    assert_eq!(parameter, &json!({ "type": "string" }));
}

#[test]
fn sends_a_schema_claude_cant_enforce_in_the_prompt() {
    let prices_by_product = json!({ "type": "object", "additionalProperties": { "type": "number", "description": "Price by product." } });
    let mut investigation = start_investigation(json!({ "resultSchema": prices_by_product }));
    let body = sent_body(&next_step(&mut investigation, None));
    assert_eq!(body.get("output_config"), None);
    assert!(body["messages"].to_string().contains("Price by product."));

    let fenced_answer = format!("Here it is for [FR_EMAIL_1]:\n```json\n{ANSWER}\n```");
    let step = next_step(
        &mut investigation,
        Some(claude_reply(&fenced_answer, "end_turn")),
    );
    assert_eq!(step["type"], "applyOutcome");
}

#[test]
fn ends_after_the_outcome_is_applied() {
    let mut investigation = start_investigation(json!({}));
    next_step(&mut investigation, None);
    let outcome = json!({ "type": "result", "explanation": "because", "result": 4 });
    assert_eq!(
        next_step(&mut investigation, Some(claude_reply(ANSWER, "end_turn"))),
        json!({ "type": "applyOutcome", "outcome": outcome, "source": "investigation" })
    );
    assert_eq!(
        next_step(&mut investigation, Some(Value::Null)),
        json!({ "type": "finished" })
    );
}

#[test]
fn uses_no_answer_that_claude_didnt_finish() {
    for stop_reason in ["max_tokens", "refusal", "schema_enforcement_failed"] {
        let step = step_after(claude_reply(ANSWER, stop_reason));
        assert_eq!(step["type"], "failed", "{stop_reason}: {step}");
    }
}

#[test]
fn gives_up_at_once_when_claude_rejects_the_request() {
    let rejected =
        json!({ "response": { "status": 401, "headers": [], "body": "invalid x-api-key" } });
    assert_eq!(
        step_after(rejected),
        json!({ "type": "failed", "message": "The provider answered with HTTP 401: invalid x-api-key" })
    );
}

#[test]
fn sends_the_same_request_twice_more_when_there_is_no_response() {
    let mut investigation = start_investigation(json!({}));
    let request = next_step(&mut investigation, None);
    let no_response = json!({ "noResponse": "connection refused" });
    for milliseconds in [2000, 4000] {
        assert_eq!(
            next_step(&mut investigation, Some(no_response.clone())),
            json!({ "type": "wait", "milliseconds": milliseconds })
        );
        assert_eq!(next_step(&mut investigation, Some(Value::Null)), request);
    }
    assert_eq!(
        next_step(&mut investigation, Some(no_response)),
        json!({ "type": "failed", "message": "The provider didn't answer: connection refused" })
    );
}

#[test]
fn answers_every_tool_call_in_order() {
    let mut investigation = start_investigation(json!({
        "investigationTools": [{ "name": "look_up", "description": "Looks up a product." }],
        "investigationBehavior": { "allowSafeToolbox": false },
    }));
    let request = next_step(&mut investigation, None);
    let tool = &sent_body(&request)["tools"][0];
    assert_eq!(tool["name"], "look_up");
    assert_eq!(
        tool["input_schema"],
        json!({ "type": "object", "properties": {} })
    );

    let calls_tools = json!([
        { "type": "tool_use", "id": "a", "name": "look_up", "input": { "qty": 1 } },
        { "type": "tool_use", "id": "b", "name": "unknown_tool", "input": {} },
        { "type": "tool_use", "id": "c", "name": "look_up", "input": { "qty": 2 } },
    ]);
    let calls_tools = reply_with(calls_tools, "tool_use");
    let step = next_step(&mut investigation, Some(calls_tools));
    let possible_calls = json!([
        { "name": "look_up", "input": { "qty": 1 } },
        { "name": "look_up", "input": { "qty": 2 } },
    ]);
    assert_eq!(step, json!({ "type": "runTools", "calls": possible_calls }));

    let arrives = json!({ "$trypatch": { "timestamp": "2026-12-26T08:00:00Z" } });
    let output = json!({ "stock": 4, "arrives": arrives });
    let replies = json!([{ "output": output }, { "error": "catalog down" }]);
    let next_request = next_step(&mut investigation, Some(replies));
    let text = |text: &str| json!([{ "type": "text", "text": text }]);
    assert_eq!(
        sent_body(&next_request)["messages"][2]["content"],
        json!([
            { "type": "tool_result", "tool_use_id": "a", "content": text("{\"stock\":4,\"arrives\":\"2026-12-26T08:00:00Z\"}") },
            { "type": "tool_result", "tool_use_id": "b", "content": text("There is no tool named unknown_tool"), "is_error": true },
            { "type": "tool_result", "tool_use_id": "c", "content": text("catalog down"), "is_error": true },
        ])
    );
}

#[test]
fn runs_a_tool_with_an_input_that_has_half_an_emoji() {
    let mut investigation = start_investigation(json!({
        "investigationTools": [{ "name": "look_up", "description": "Looks up a product." }],
    }));
    next_step(&mut investigation, None);
    let calls_tool = json!([
        { "type": "tool_use", "id": "a", "name": "look_up", "input": { "product": "HALF" } },
    ]);
    let mut reply = reply_with(calls_tool, "tool_use");
    let body = reply["response"]["body"].as_str().unwrap();
    reply["response"]["body"] = json!(body.replace("HALF", "\\ud83d"));
    let step = next_step(&mut investigation, Some(reply));
    assert_eq!(step["calls"][0]["input"]["product"], "\u{fffd}", "{step}");
}

fn mcp_tools(tool_names: &[&str]) -> Value {
    let tools = tool_names.iter().map(|name| {
        json!({ "name": name, "description": "Queries.", "inputSchema": { "type": "object" }, "annotations": {} })
    });
    tools.collect()
}

#[test]
fn offers_the_allowed_tools_of_connected_mcp_servers_and_runs_them() {
    let mut investigation = start_investigation(json!({
        "investigationTools": [{ "name": "query", "description": "Queries." }],
        "investigationBehavior": { "allowSafeToolbox": false },
        "mcpServers": [
            { "name": "orders", "allowedTools": ["query", "qurey", "cancel"] },
            { "name": "logs" },
            { "name": "unreachable" },
        ],
    }));
    let step = next_step(&mut investigation, None);
    assert_eq!(step, json!({ "type": "connectMcpServers" }));

    let tools_by_server = json!({
        "logs": mcp_tools(&["query", "errors.count"]),
        "orders": mcp_tools(&["query", "delete"]),
    });
    let step = next_step(&mut investigation, Some(tools_by_server));
    let warning = "The MCP server orders doesn't have these allowed tools: qurey, cancel";
    assert_eq!(
        step,
        json!({ "type": "log", "level": "warn", "message": warning })
    );
    let request = next_step(&mut investigation, Some(Value::Null));
    let body = sent_body(&request);
    let tools = body["tools"].as_array().unwrap().iter();
    let tool_names: Vec<_> = tools.map(|tool| &tool["name"]).collect();
    assert_eq!(
        json!(tool_names),
        json!([
            "query",
            "orders__query",
            "logs__query",
            "logs__errors_count"
        ])
    );
    assert_eq!(
        body["tools"][1]["input_schema"],
        json!({ "type": "object", "properties": {} })
    );

    let calls_tools = json!([
        { "type": "tool_use", "id": "a", "name": "logs__errors_count", "input": { "id": 1 } },
        { "type": "tool_use", "id": "b", "name": "query", "input": {} },
        { "type": "tool_use", "id": "c", "name": "orders__delete", "input": {} },
    ]);
    let calls_tools = reply_with(calls_tools, "tool_use");
    let step = next_step(&mut investigation, Some(calls_tools));
    assert_eq!(
        step["calls"],
        json!([
            { "mcpServer": "logs", "name": "errors.count", "input": { "id": 1 } },
            { "name": "query", "input": {} },
        ])
    );
}

#[test]
fn fails_when_the_model_couldnt_call_an_mcp_tool_by_its_name() {
    let long_name = "a".repeat(59);
    for (tool_name, expected) in [
        (
            "query",
            "The MCP tool logs__query has the same name as another tool",
        ),
        (
            &long_name,
            &format!(
                "The MCP tool name logs__{long_name} is longer than 64 characters, so its server needs a shorter name"
            ),
        ),
    ] {
        let mut investigation = start_investigation(json!({
            "investigationTools": [{ "name": "logs__query", "description": "Queries." }],
            "mcpServers": [{ "name": "logs" }],
        }));
        next_step(&mut investigation, None);
        let tools_by_server = json!({ "logs": mcp_tools(&[tool_name]) });
        let step = next_step(&mut investigation, Some(tools_by_server));
        assert_eq!(step, json!({ "type": "failed", "message": expected }));
    }
}

#[test]
fn runs_the_built_in_tools() {
    let mut investigation = start_investigation(json!({}));
    let request = next_step(&mut investigation, None);
    let body = sent_body(&request);
    let tools = body["tools"].as_array().unwrap().iter();
    let tool_names: Vec<_> = tools.map(|tool| &tool["name"]).collect();
    assert_eq!(
        json!(tool_names),
        json!([
            "trypatch_builtin_wait",
            "trypatch_builtin_read_call_context",
            "trypatch_builtin_decode",
            "trypatch_builtin_encode",
        ])
    );

    let calls_tools = json!([
        { "type": "tool_use", "id": "a", "name": "trypatch_builtin_read_call_context", "input": { "root": "args", "path": [0] } },
        { "type": "tool_use", "id": "b", "name": "trypatch_builtin_wait", "input": { "durationMs": 1500 } },
        { "type": "tool_use", "id": "c", "name": "trypatch_builtin_wait", "input": { "durationMs": 600001 } },
        { "type": "tool_use", "id": "d", "name": "trypatch_builtin_decode", "input": { "encoding": "hex", "value": "6869" } },
        { "type": "tool_use", "id": "e", "name": "trypatch_builtin_encode", "input": { "encoding": "rot13", "value": "hi" } },
    ]);
    let calls_tools = reply_with(calls_tools, "tool_use");
    let step = next_step(&mut investigation, Some(calls_tools));
    assert_eq!(step, json!({ "type": "wait", "milliseconds": 1500 }));
    let step = next_step(&mut investigation, Some(Value::Null));
    assert_eq!(
        step,
        json!({ "type": "runTools", "calls": [
            { "name": "trypatch_builtin_read_call_context", "input": { "root": "args", "path": [0] } },
        ] })
    );

    let request = next_step(&mut investigation, Some(json!([{ "output": "3" }])));
    let results = &sent_body(&request)["messages"][2]["content"];
    let results = results.as_array().unwrap().iter();
    let texts: Vec<_> = results
        .map(|result| &result["content"][0]["text"])
        .collect();
    assert_eq!(
        json!(texts),
        json!([
            "3",
            "Waited 1500 ms",
            "The longest possible wait is 600000 ms",
            "hi",
            "Invalid input: unknown variant `rot13`, expected one of `base64`, `base64url`, `hex`, `jwt`",
        ])
    );
}

#[test]
fn hides_encoded_text_from_the_model_only_when_it_has_a_redacted_value() {
    let mut investigation = start_investigation(json!({
        "investigationTools": [{ "name": "look_up", "description": "Looks up a customer." }],
        "redactConfig": { "terms": ["price"] },
    }));
    let request = next_step(&mut investigation, None);
    let prompt = &sent_body(&request)["messages"][0]["content"][0]["text"];
    let prompt = prompt.as_str().unwrap();
    let placeholder = prompt
        .trim_start_matches("What's the ")
        .trim_end_matches('?');

    let encodes = json!([
        { "type": "tool_use", "id": "a", "name": "trypatch_builtin_encode", "input": { "encoding": "base64", "value": "hello" } },
        { "type": "tool_use", "id": "b", "name": "trypatch_builtin_encode", "input": { "encoding": "base64", "value": format!("user:{placeholder}") } },
    ]);
    let request = next_step(&mut investigation, Some(reply_with(encodes, "tool_use")));
    let body = sent_body(&request);
    let result = |index: usize| &body["messages"][2]["content"][index]["content"][0]["text"];
    assert_eq!(result(0), "aGVsbG8=");
    let encoded_placeholder = result(1).as_str().unwrap();
    assert!(
        encoded_placeholder.starts_with("[FR_"),
        "{encoded_placeholder}"
    );

    let looks_up = json!([
        { "type": "tool_use", "id": "c", "name": "look_up", "input": { "authorization": format!("Basic {encoded_placeholder}") } },
    ]);
    let step = next_step(&mut investigation, Some(reply_with(looks_up, "tool_use")));
    assert_eq!(
        step["calls"][0]["input"]["authorization"],
        "Basic dXNlcjpwcmljZQ=="
    );
}

#[test]
fn offers_and_runs_the_expression_test_tool_when_memory_is_on() {
    let without_memory = json!({ "investigationBehavior": { "allowSafeToolbox": false } });
    let request = next_step(&mut start_investigation(without_memory), None);
    assert_eq!(sent_body(&request).get("tools"), None);

    let mut investigation = start_investigation(json!({
        "investigationBehavior": { "allowSafeToolbox": false },
        "memory": {},
    }));
    let request = ask_with_empty_memory(&mut investigation);
    let tools = &sent_body(&request)["tools"];
    assert_eq!(tools.as_array().unwrap().len(), 1);
    assert_eq!(tools[0]["name"], "trypatch_builtin_test_cel_expression");

    let builder = |expression: &str, sample_step_results: &str| json!({ "kind": "builder", "expression": expression, "sampleStepResults": sample_step_results });
    let inputs = [
        json!({ "kind": "matcher", "expression": "error.status == 429" }),
        builder(
            "{'price': args[0].qty * steps.found.price}",
            r#"{ "found": { "price": 2.5 } }"#,
        ),
        builder("args[0].email", "{}"),
        builder("1", "[]"),
        builder("args[0].nope", "{}"),
        builder(
            "'a'.replace('a', 'aaaaaaaaaaaaaaaaaaaaaaaaa').replace('a', 'aaaaaaaaaaaaaaaaaaaaaaaaa').replace('a', 'aaaaaaaaaaaaaaaaaaaaaaaaa')",
            "{}",
        ),
    ];
    let calls_tools = inputs.iter().enumerate().map(|(index, input)| {
        let name = "trypatch_builtin_test_cel_expression";
        json!({ "type": "tool_use", "id": format!("call_{index}"), "name": name, "input": input })
    });
    let calls_tools = reply_with(calls_tools.collect(), "tool_use");
    let request = next_step(&mut investigation, Some(calls_tools));
    let body = sent_body(&request);
    let shown = |index: usize| {
        let result = &body["messages"][2]["content"][index];
        (
            result["content"][0]["text"].as_str().unwrap(),
            result["is_error"] == true,
        )
    };
    assert_eq!(shown(0), ("true", false));
    assert_eq!(shown(1), (r#"{"price":7.5}"#, false));
    assert!(shown(2).0.starts_with("[FR_EMAIL_"), "{:?}", shown(2));
    let (message, is_error) = shown(3);
    assert!(message.starts_with("sampleStepResults must be a JSON object") && is_error);
    assert_eq!(shown(4), ("CEL evaluation failed: No such key: nope", true));
    let too_long = "The expression works, but its result is too long to show: 15627 bytes";
    assert_eq!(shown(5), (too_long, false));
}

/// The request to the provider, after reading memory for entries to reuse, to confirm, and to show as failed.
fn ask_with_empty_memory(investigation: &mut Investigation) -> Value {
    assert_eq!(next_step(investigation, None)["type"], "readMemory");
    let nothing_stored = json!({ "value": null });
    for _ in 0..2 {
        let step = next_step(investigation, Some(nothing_stored.clone()));
        assert_eq!(step["type"], "readMemory");
    }
    let request = next_step(investigation, Some(nothing_stored));
    assert_eq!(request["type"], "sendHttpRequest");
    request
}

fn learning_reply(result: Value, matcher: &str) -> Value {
    let answer = json!({
        "outcome": { "type": "result", "explanation": "because", "result": result },
        "memory": {
            "matcher": matcher,
            "builder": { "steps": [], "outcomeExpression": "{'type': 'result', 'result': args[0].qty + 1.0}" },
        },
    });
    claude_reply(&answer.to_string(), "end_turn")
}

#[test]
fn stores_what_the_model_learned_before_it_applies_the_outcome() {
    let memory = json!({ "memory": { "namespace": "prices" } });
    let mut investigation = start_investigation(memory);
    ask_with_empty_memory(&mut investigation);
    let step = next_step(
        &mut investigation,
        Some(learning_reply(json!(4), "error.status == 429")),
    );
    assert_eq!(step["type"], "checkOutcome");
    assert_eq!(step["outcome"]["result"], 4);
    let key = "trypatch:memory:prices";
    let step = next_step(&mut investigation, Some(Value::Null));
    assert_eq!(step, json!({ "type": "readMemory", "key": key }));

    let from_another_version = json!({ "value": r#"{ "version": 1, "entries": {} }"# });
    let step = next_step(&mut investigation, Some(from_another_version));
    assert_eq!(
        step["message"],
        "Ignoring unreadable memory stored under trypatch:memory:prices, which the next change overwrites: it has \
        version 1, not 5"
    );
    let step = next_step(&mut investigation, Some(Value::Null));
    assert_eq!(step["type"], "writeMemory");
    assert_eq!(step["key"], key);
    let stored: Value = serde_json::from_str(step["value"].as_str().unwrap()).unwrap();
    let entry = &stored["entries"][0];
    assert_eq!(entry["explanation"], "because");
    assert_eq!(entry["rememberedAt"], "2026-12-24T10:00:00.012Z");
    assert_eq!(
        entry["firstCall"],
        json!({
            "functionName": "getQuote",
            "error": { "status": 429 },
            "args": [{ "qty": 3, "email": "joe@example.com" }],
            "startedAt": "2026-12-24T10:00:00Z",
            "durationMs": 12.0,
        })
    );

    let step = next_step(&mut investigation, Some(Value::Null));
    assert_eq!(step["type"], "applyOutcome");
    assert_eq!(step["source"], "investigation");
}

#[test]
fn applies_but_doesnt_store_an_outcome_later_calls_shouldnt_get() {
    let mut doesnt_fit = start_investigation(json!({ "memory": {} }));
    ask_with_empty_memory(&mut doesnt_fit);
    let learned = learning_reply(json!("four"), "error.status == 429");
    next_step(&mut doesnt_fit, Some(learned));
    let step = next_step(&mut doesnt_fit, Some(json!("The result isn't a number")));
    assert_eq!(step["type"], "applyOutcome");

    for (learned, problem) in [
        (
            learning_reply(json!(5), "error.status == 429"),
            "The builder doesn't reproduce your outcome for the current call; it returned \
            {\"result\":4,\"type\":\"result\"}",
        ),
        (
            learning_reply(json!(4), "error.nope == 1"),
            "matcher: CEL evaluation failed: No such key: nope",
        ),
    ] {
        let no_retries = json!({ "memory": { "expressionRetries": 0 } });
        let mut fails_its_check = start_investigation(no_retries);
        ask_with_empty_memory(&mut fails_its_check);
        next_step(&mut fails_its_check, Some(learned));
        let step = next_step(&mut fails_its_check, Some(Value::Null));
        let message = step["message"].as_str().unwrap();
        let explained =
            "Memory expressions still fail their check, so this failure isn't remembered: ";
        assert_eq!(message.strip_prefix(explained), Some(problem));
        let step = next_step(&mut fails_its_check, Some(Value::Null));
        assert_eq!(step["type"], "applyOutcome");
    }
}

const DOUBLES_THE_QUANTITY: &str = "{'type': 'result', 'result': args[0].qty * 2.0}";

fn stored_call() -> Value {
    json!({
        "functionName": "getQuote",
        "error": { "status": 429 },
        "args": [{ "placedAt": { "$trypatch": { "timestamp": "2026-12-01T08:00:00Z" } } }],
        "startedAt": "2026-12-24T09:00:00Z",
        "durationMs": 12,
    })
}

/// An entry with enough confirmations to be reused.
fn trusted_entry(outcome_expression: &str) -> Value {
    json!({
        "matcher": "error.status == 429",
        "builder": { "steps": [], "outcomeExpression": outcome_expression },
        "confirmations": 3,
        "explanation": "because",
        "firstCall": stored_call(),
        "nonMatchingCalls": [],
        "rememberedAt": "2026-12-24T09:00:00Z",
        "lastMatchedAt": "2026-12-24T09:58:00Z",
    })
}

fn failed_entry(message: &str) -> Value {
    json!({
        "matcher": "error.status == 429",
        "builder": { "steps": [], "outcomeExpression": "args[0].price" },
        "explanation": "because",
        "firstCall": stored_call(),
        "failedCall": stored_call(),
        "failedAt": "2026-12-24T09:30:00Z",
        "failure": { "type": "builderFailed", "message": message },
    })
}

fn memory_reply(entries: Value, failed_entries: Value) -> Value {
    let stored = json!({ "version": 5, "entries": entries, "failedEntries": failed_entries });
    json!({ "value": stored.to_string() })
}

fn written_memory(step: &Value) -> Value {
    assert_eq!(step["type"], "writeMemory");
    serde_json::from_str(step["value"].as_str().unwrap()).unwrap()
}

#[test]
fn reuses_a_trusted_entry_and_records_the_match_once_a_minute() {
    let mut investigation = start_investigation(json!({ "memory": {} }));
    next_step(&mut investigation, None);
    let entry = trusted_entry(DOUBLES_THE_QUANTITY);
    let stored = memory_reply(json!([entry]), json!([]));
    let step = next_step(&mut investigation, Some(stored.clone()));
    assert_eq!(step["type"], "checkOutcome");
    let step = next_step(&mut investigation, Some(Value::Null));
    let outcome = json!({ "type": "result", "explanation": "because", "result": 6 });
    assert_eq!(
        step,
        json!({ "type": "applyOutcome", "outcome": outcome, "source": "memory" })
    );
    let step = next_step(&mut investigation, Some(Value::Null));
    assert_eq!(step["type"], "readMemory");
    let step = next_step(&mut investigation, Some(stored));
    let last_matched_at = &written_memory(&step)["entries"][0]["lastMatchedAt"];
    assert_eq!(last_matched_at, "2026-12-24T10:00:00.012Z");

    let mut within_a_minute = start_investigation(json!({ "memory": {} }));
    next_step(&mut within_a_minute, None);
    let mut entry = trusted_entry(DOUBLES_THE_QUANTITY);
    entry["lastMatchedAt"] = json!("2026-12-24T09:59:30Z");
    let stored = memory_reply(json!([entry]), json!([]));
    next_step(&mut within_a_minute, Some(stored));
    next_step(&mut within_a_minute, Some(Value::Null));
    let step = next_step(&mut within_a_minute, Some(Value::Null));
    assert_eq!(step, json!({ "type": "finished" }));
}

#[test]
fn tries_the_next_entry_when_a_builder_fails() {
    let mut investigation = start_investigation(json!({ "memory": {} }));
    next_step(&mut investigation, None);
    let broken = trusted_entry("args[0].price");
    let entries = json!([broken, trusted_entry(DOUBLES_THE_QUANTITY)]);
    let failed_entries = json!([
        failed_entry("first"),
        failed_entry("second"),
        failed_entry("third"),
    ]);
    let stored = memory_reply(entries, failed_entries);
    let step = next_step(&mut investigation, Some(stored.clone()));
    assert_eq!(
        step["message"],
        "A memory entry won't be used anymore, because its builder failed: outcomeExpression: CEL evaluation failed: No such key: price"
    );
    next_step(&mut investigation, Some(Value::Null));
    let step = next_step(&mut investigation, Some(stored));
    let written = written_memory(&step);
    assert_eq!(written["entries"].as_array().unwrap().len(), 1);
    let latest = &written["failedEntries"][2];
    assert_eq!(latest["explanation"], "because");
    assert_eq!(latest["failedAt"], "2026-12-24T10:00:00.012Z");
    let failed_entries = written["failedEntries"].as_array().unwrap().iter();
    let messages: Vec<_> = failed_entries
        .map(|failed| &failed["failure"]["message"])
        .collect();
    assert_eq!(
        json!(messages),
        json!([
            "second",
            "third",
            "outcomeExpression: CEL evaluation failed: No such key: price"
        ])
    );
    let step = next_step(&mut investigation, Some(Value::Null));
    assert_eq!(step["type"], "checkOutcome");
    assert_eq!(step["outcome"]["result"], 6);
}

#[test]
fn shows_the_model_failed_entries_for_the_same_failure() {
    let mut investigation = start_investigation(json!({ "memory": {} }));
    next_step(&mut investigation, None);
    let mut for_another_failure = failed_entry("another failure");
    for_another_failure["matcher"] = json!("error.status == 500");
    let mut with_long_call = failed_entry("no price");
    with_long_call["failedCall"]["args"] = json!(["x".repeat(50_000)]);
    let stored = memory_reply(json!([]), json!([for_another_failure, with_long_call]));
    next_step(&mut investigation, Some(stored.clone()));
    next_step(&mut investigation, Some(stored.clone()));
    let request = next_step(&mut investigation, Some(stored));
    let prompt = &sent_body(&request)["messages"][0]["content"][0]["text"];
    let prompt = prompt.as_str().unwrap();
    assert!(prompt.contains("Its builder failed with \"no price\" for this call:"));
    assert!(
        prompt.contains("\"placedAt\": \"2026-12-01T08:00:00Z\""),
        "{prompt}"
    );
    assert!(prompt.contains("xxx... (cut short)"));
    assert!(!prompt.contains("another failure"));
}

#[test]
fn fails_when_the_store_does_unless_the_outcome_was_already_applied() {
    let store_fails = json!({ "error": "connection refused" });
    let mut before = start_investigation(json!({ "memory": {} }));
    next_step(&mut before, None);
    let step = next_step(&mut before, Some(store_fails.clone()));
    let message = "Reading memory failed: connection refused";
    assert_eq!(step, json!({ "type": "failed", "message": message }));

    let mut after = start_investigation(json!({ "memory": {} }));
    next_step(&mut after, None);
    let entry = trusted_entry(DOUBLES_THE_QUANTITY);
    let stored = memory_reply(json!([entry]), json!([]));
    next_step(&mut after, Some(stored.clone()));
    next_step(&mut after, Some(Value::Null));
    next_step(&mut after, Some(Value::Null));
    next_step(&mut after, Some(stored));
    let step = next_step(&mut after, Some(json!("disk full")));
    assert_eq!(
        step["message"],
        "Memory wasn't updated after its outcome was used: Writing memory failed: disk full"
    );
    let step = next_step(&mut after, Some(Value::Null));
    assert_eq!(step, json!({ "type": "finished" }));
}

fn untrusted_entry(outcome_expression: &str) -> Value {
    let mut entry = trusted_entry(outcome_expression);
    entry["confirmations"] = json!(1);
    entry["firstCall"]["args"] = json!([{ "qty": 1 }]);
    entry
}

/// The request that asks the model about the only entry in memory. Its builder must have no tool steps.
fn ask_to_confirm(investigation: &mut Investigation, entry: &Value) -> Value {
    let stored = memory_reply(json!([entry]), json!([]));
    next_step(investigation, None);
    next_step(investigation, Some(stored.clone()));
    let step = next_step(investigation, Some(stored.clone()));
    assert_eq!(step["type"], "checkOutcome");
    let step = next_step(investigation, Some(Value::Null));
    assert_eq!(step["type"], "readMemory");
    let request = next_step(investigation, Some(stored));
    assert_eq!(request["type"], "sendHttpRequest");
    request
}

fn verdict_reply(verdict: Value) -> Value {
    claude_reply(&json!({ "verdict": verdict }).to_string(), "end_turn")
}

#[test]
fn asks_the_model_about_an_entry_without_enough_confirmations() {
    let mut investigation = start_investigation(json!({ "memory": {} }));
    let mut entry = untrusted_entry(DOUBLES_THE_QUANTITY);
    entry["nonMatchingCalls"] = json!([stored_call()]);
    let request = ask_to_confirm(&mut investigation, &entry);
    let prompt = &sent_body(&request)["messages"][0]["content"][0]["text"];
    let prompt = prompt.as_str().unwrap();
    for expected in [
        "What's the price?\n\nA remembered matcher accepted this call.",
        "Matcher: error.status == 429",
        "\"result\":6",
        "including the one that learned it: 1.",
        "First remembered call, for which the builder is correct:\n{",
        "Calls the matcher must not match, numbered:\n1. {",
    ] {
        assert!(prompt.contains(expected), "{expected} isn't in {prompt}");
    }

    let confirms = json!({ "type": "confirm", "explanation": "same failure" });
    next_step(&mut investigation, Some(verdict_reply(confirms)));
    let stored = memory_reply(json!([entry]), json!([]));
    let step = next_step(&mut investigation, Some(stored));
    assert_eq!(written_memory(&step)["entries"][0]["confirmations"], 2);
    let step = next_step(&mut investigation, Some(Value::Null));
    assert_eq!(step["source"], "memoryConfirmation");
    assert_eq!(step["outcome"]["explanation"], "same failure");
}

#[test]
fn shows_the_model_a_date_from_a_step_as_text_but_gives_expressions_the_date() {
    let look_up = json!({ "name": "look_up", "description": "Looks up an order." });
    let mut investigation = start_investigation(json!({
        "memory": {},
        "investigationTools": [look_up],
    }));
    let mut entry = untrusted_entry(
        "{'type': 'result', 'result': steps.order.placedAt < timing.startedAt ? 1.0 : 2.0}",
    );
    entry["builder"]["steps"] = json!([
        { "type": "toolCall", "name": "order", "toolName": "look_up", "inputExpression": "{}" },
    ]);
    let stored = memory_reply(json!([entry]), json!([]));
    next_step(&mut investigation, None);
    next_step(&mut investigation, Some(stored.clone()));
    next_step(&mut investigation, Some(stored.clone()));
    let placed_at = json!({ "$trypatch": { "timestamp": "2026-12-20T08:00:00Z" } });
    let output = json!([{ "output": { "placedAt": placed_at } }]);
    let step = next_step(&mut investigation, Some(output));
    assert_eq!(step["outcome"]["result"], 1, "{step}");

    next_step(&mut investigation, Some(Value::Null));
    let request = next_step(&mut investigation, Some(stored));
    let prompt = &sent_body(&request)["messages"][0]["content"][0]["text"];
    let prompt = prompt.as_str().unwrap();
    assert!(prompt.contains(r#"{"order":{"placedAt":"2026-12-20T08:00:00Z"}}"#));
    assert!(!prompt.contains("$trypatch"));
}

#[test]
fn hides_a_secret_a_builder_encoded_from_the_model_but_not_from_its_next_steps() {
    let look_up = json!({ "name": "look_up", "description": "Looks up a customer." });
    let mut investigation = start_investigation(json!({
        "memory": {},
        "investigationTools": [look_up],
    }));
    let mut entry = untrusted_entry("{'type': 'result', 'result': 1.0}");
    let encodes = json!({
        "type": "toolCall",
        "name": "encoded",
        "toolName": "trypatch_builtin_encode",
        "inputExpression": "{'encoding': 'base64', 'value': args[0].email}",
    });
    let looks_up = json!({
        "type": "toolCall",
        "name": "found",
        "toolName": "look_up",
        "inputExpression": "{'authorization': steps.encoded}",
    });
    entry["builder"]["steps"] = json!([encodes, looks_up]);
    let stored = memory_reply(json!([entry]), json!([]));
    next_step(&mut investigation, None);
    next_step(&mut investigation, Some(stored.clone()));
    let encoded_email = "am9lQGV4YW1wbGUuY29t";
    let step = next_step(&mut investigation, Some(stored.clone()));
    assert_eq!(step["calls"][0]["input"]["authorization"], encoded_email);

    let output = json!([{ "output": { "pin": "8261" } }]);
    let step = next_step(&mut investigation, Some(output));
    assert_eq!(step["type"], "checkOutcome");
    next_step(&mut investigation, Some(Value::Null));
    let request = next_step(&mut investigation, Some(stored));
    let body = request["body"].as_str().unwrap();
    assert!(body.contains("steps already ran for this call"));
    for secret in ["joe@example.com", encoded_email, "8261"] {
        assert!(!body.contains(secret), "{secret} is in {body}");
    }
}

#[test]
fn rejects_an_adjustment_that_breaks_what_the_entry_was_right_about() {
    let adjust = |matcher: Value, outcome_expression: Option<&str>| {
        let builder = outcome_expression
            .map(|expression| json!({ "steps": [], "outcomeExpression": expression }));
        json!({ "type": "adjust", "explanation": "not quite", "matcher": matcher, "builder": builder })
    };
    let cannot_be_used = "The model's adjustment of a memory entry can't be used: ";
    for (verdict, expected) in [
        (
            adjust(Value::Null, None),
            "The model adjusted a memory entry without changing it".to_owned(),
        ),
        (
            adjust(json!("error.status == 500"), None),
            format!("{cannot_be_used}the matcher returns false for the first remembered call"),
        ),
        (
            adjust(json!("error.status > 400"), None),
            format!("{cannot_be_used}the matcher returns true for call 1 it must not match"),
        ),
        (
            adjust(Value::Null, Some("{'type': 'result', 'result': 5.0}")),
            format!("{cannot_be_used}the builder changes the outcome of the first remembered call"),
        ),
        (
            adjust(
                Value::Null,
                Some("{'type': 'result', 'result': args[0].qty == 1.0 ? 2.0 : args[0].price}"),
            ),
            format!("{cannot_be_used}outcomeExpression: CEL evaluation failed: No such key: price"),
        ),
    ] {
        let mut investigation = start_investigation(json!({ "memory": {} }));
        let mut entry = untrusted_entry(DOUBLES_THE_QUANTITY);
        let mut non_matching_call = stored_call();
        non_matching_call["error"]["status"] = json!(404);
        entry["nonMatchingCalls"] = json!([non_matching_call]);
        ask_to_confirm(&mut investigation, &entry);
        let step = next_step(&mut investigation, Some(verdict_reply(verdict)));
        assert_eq!(step, json!({ "type": "failed", "message": expected }));
    }
}

#[test]
fn forgets_an_entry_that_wrongly_accepted_too_many_calls() {
    let mut investigation = start_investigation(json!({ "memory": { "maxNonMatchingCalls": 0 } }));
    let entry = untrusted_entry(DOUBLES_THE_QUANTITY);
    ask_to_confirm(&mut investigation, &entry);
    let adjusts = json!({
        "type": "adjust",
        "explanation": "not quite",
        "matcher": "args[0].qty == 1.0",
        "builder": null,
    });
    let step = next_step(&mut investigation, Some(verdict_reply(adjusts)));
    assert_eq!(
        step["message"],
        "Forgetting a memory entry, because its matcher wrongly accepted more than 0 calls"
    );
    next_step(&mut investigation, Some(Value::Null));
    let stored = memory_reply(json!([entry]), json!([]));
    let step = next_step(&mut investigation, Some(stored));
    assert_eq!(written_memory(&step)["entries"], json!([]));
    next_step(&mut investigation, Some(Value::Null));
    let request = next_step(&mut investigation, Some(json!({ "value": null })));
    let messages = &sent_body(&request)["messages"];
    let prompt = messages[2]["content"][0]["text"].as_str().unwrap();
    assert!(prompt.starts_with("The adjustment is saved"), "{prompt}");
}

#[test]
fn reuses_an_entry_other_calls_confirmed_while_this_one_waited_for_its_slot() {
    let mut investigation = start_investigation(json!({ "memory": {} }));
    let untrusted = memory_reply(json!([untrusted_entry(DOUBLES_THE_QUANTITY)]), json!([]));
    let trusted = memory_reply(json!([trusted_entry(DOUBLES_THE_QUANTITY)]), json!([]));
    next_step(&mut investigation, None);
    let step = investigation.next_step(Some(&untrusted.to_string()));
    assert_eq!(step, r#"{"type":"acquireLimiterSlot"}"#);
    let step = next_step(&mut investigation, Some(Value::Null));
    assert_eq!(step["type"], "readMemory");
    next_step(&mut investigation, Some(trusted));
    let step = investigation.next_step(Some("null"));
    assert_eq!(step, r#"{"type":"releaseLimiterSlot"}"#);
    let step = next_step(&mut investigation, Some(Value::Null));
    assert_eq!(step["type"], "applyOutcome");
    assert_eq!(step["source"], "memory");
}
