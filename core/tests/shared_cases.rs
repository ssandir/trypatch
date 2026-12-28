//! Runs the cases in `../spec` with a simulated language library that also plays the provider.
#![allow(clippy::unwrap_used)]
use regex::Regex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs::read_to_string;
use trypatch_core::api::DecoratedFunction;

/// What the core can't do yet: reuse, confirm and adjust entries. Remove a case once it passes.
const CASES_NOT_BUILT_YET: [&str; 14] = [
    "learns an outcome, confirms it, then reuses it without the provider",
    "asks again when the matcher doesn't accept the call",
    "adjusts a matcher that accepts another failure, then learns that one too",
    "adjusts a builder that gives the wrong outcome",
    "runs a builder's tool step when it reuses the entry",
    "runs a built-in tool as a builder's step",
    "investigates again when a builder's tool step names an unknown tool",
    "investigates again when the builder fails for a later call",
    "investigates again when the built result doesn't fit the schema",
    "stops reusing an entry whose result tool fails",
    "doesn't reuse an entry whose result tool failed for the call that taught it",
    "reuses a custom error",
    "reads JSON text in the error with parseJson",
    "restores redacted values in what it remembers",
];
const PROVIDERS: [&str; 3] = ["claude", "openai", "openai-compatible"];
const TOPICS: [&str; 5] = ["memory", "outcomes", "providerErrors", "redaction", "tools"];

/// `$ORDER` in the cases is how an expression reads the argument.
fn read_spec(path: &str) -> Value {
    let spec = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec");
    let text = read_to_string(format!("{spec}/{path}.json")).unwrap();
    serde_json::from_str(&text.replace("$ORDER", "args[0]")).unwrap()
}

fn items(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn find_named<'a>(definitions: &'a Value, name: &Value) -> &'a Value {
    let mut definitions = items(definitions).iter();
    definitions
        .find(|definition| definition["name"] == *name)
        .unwrap()
}

/// The definitions as the core takes them, without the property only this test reads.
fn without_property(definitions: &Value, property: &str) -> Value {
    let mut definitions = definitions.clone();
    for definition in definitions.as_array_mut().unwrap() {
        definition.as_object_mut().unwrap().remove(property);
    }
    definitions
}

fn fits(schema: &Value, value: &Value) -> bool {
    schema.is_null() || jsonschema::is_valid(schema, value)
}

/// `tool_calls` with an id each, in a provider's format.
fn with_ids(tool_calls: &[Value], write: impl Fn(String, &Value) -> Value) -> Value {
    let numbered = tool_calls.iter().enumerate();
    numbered
        .map(|(index, call)| write(format!("call_{index}"), call))
        .collect()
}

/// The reply with the placeholder the request showed, since a model can't know another one.
fn with_email_placeholder(reply: &Value, sent_body: &str) -> Value {
    let placeholder = Regex::new(r"\[FR_EMAIL_[0-9a-f]+\]").unwrap();
    let placeholder = placeholder.find(sent_body);
    let placeholder = placeholder.map_or("no email placeholder in the request", |found| {
        found.as_str()
    });
    let reply = reply.to_string().replace("$EMAIL_PLACEHOLDER", placeholder);
    serde_json::from_str(&reply).unwrap()
}

fn claude_message(text: &Value, tool_calls: &[Value]) -> Value {
    let (content, stop_reason) = match tool_calls {
        [] => (json!([{ "type": "text", "text": text }]), "end_turn"),
        _ => {
            let content = with_ids(
                tool_calls,
                |id, call| json!({ "type": "tool_use", "id": id, "name": call["name"], "input": call["input"] }),
            );
            (content, "tool_use")
        }
    };
    json!({
        "id": "msg_1",
        "type": "message",
        "role": "assistant",
        "model": "claude-sonnet-5",
        "content": content,
        "stop_reason": stop_reason,
        "stop_sequence": null,
        "usage": { "input_tokens": 1, "output_tokens": 1 },
    })
}

fn openai_response(text: &Value, tool_calls: &[Value]) -> Value {
    let output = match tool_calls {
        [] => json!([{
            "type": "message",
            "id": "msg_1",
            "role": "assistant",
            "status": "completed",
            "content": [{ "type": "output_text", "text": text, "annotations": [] }],
        }]),
        _ => with_ids(tool_calls, |id, call| {
            json!({
                "type": "function_call",
                "id": format!("fc_{id}"),
                "call_id": id,
                "name": call["name"],
                "arguments": call["input"].to_string(),
                "status": "completed",
            })
        }),
    };
    json!({
        "id": "resp_1",
        "object": "response",
        "created_at": 1,
        "status": "completed",
        "model": "gpt-5.5",
        "output": output,
        "usage": { "input_tokens": 1, "output_tokens": 1, "total_tokens": 2 },
    })
}

fn chat_completion(text: &Value, tool_calls: &[Value]) -> Value {
    let (message, finish_reason) = match tool_calls {
        [] => (json!({ "role": "assistant", "content": text }), "stop"),
        _ => {
            let tool_calls = with_ids(tool_calls, |id, call| {
                let input = call["input"].to_string();
                json!({ "id": id, "type": "function", "function": { "name": call["name"], "arguments": input } })
            });
            let message = json!({ "role": "assistant", "content": null, "tool_calls": tool_calls });
            (message, "tool_calls")
        }
    };
    json!({
        "id": "chatcmpl-1",
        "object": "chat.completion",
        "created": 1,
        "model": "llama",
        "choices": [{ "index": 0, "message": message, "finish_reason": finish_reason }],
        "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 },
    })
}

struct SimulatedLibrary<'a> {
    provider: &'a str,
    decorated_function: &'a Value,
    case: &'a Value,
    sent_bodies: Vec<String>,
    tool_runs: Vec<Value>,
    sent_schema: Value,
    stored_memory: HashMap<String, String>,
}

impl SimulatedLibrary<'_> {
    fn core_options(&self) -> Value {
        let mut provider_options = match self.provider {
            "openai-compatible" => json!({
                "baseURL": "http://localhost/v1",
                "model": "llama",
                "supportsStructuredOutputs": true,
            }),
            _ => json!({ "apiKey": "key" }),
        };
        provider_options["provider"] = json!(self.provider);
        if let Some(changed) = self.case["options"]["investigationProvider"].as_object() {
            let provider_options = provider_options.as_object_mut().unwrap();
            provider_options.extend(changed.clone());
        }
        let behavior = self.case["options"].get("investigationBehavior");
        let redact_config = self.case["options"].get("redactConfig");
        let memory = self.case["options"].get("memory").map(|options| {
            let mut options = options.clone();
            options["namespace"] = json!("getQuote");
            options
        });
        json!({
            "memory": memory,
            "investigationProvider": provider_options,
            "investigationBehavior": behavior.unwrap_or(&json!({})),
            "redactConfig": redact_config.unwrap_or(&json!({})),
            "resultSchema": self.decorated_function["resultSchema"],
            "customErrors": without_property(&self.decorated_function["customErrors"], "propagate"),
            "investigationTools": without_property(&self.decorated_function["investigationTools"], "results"),
            "resultTools": without_property(&self.decorated_function["resultTools"], "results"),
        })
    }

    /// What the caller gets for one call, and the outcome that would be reported.
    fn call(&mut self, call: &Value) -> Value {
        let function = DecoratedFunction::new(&self.core_options().to_string()).unwrap();
        let failed_call = json!({
            "functionKind": "function",
            "functionName": "getQuote",
            "startedAt": "2026-12-24T10:00:00.000Z",
            "durationMs": 12,
            "arguments": call["order"].to_string(),
            "error": call["error"].to_string(),
            "data": { "error": call["error"], "args": [call["order"]] },
        });
        let mut investigation = function
            .start_investigation(&failed_call.to_string())
            .unwrap();
        let mut call_end = json!({ "throws": "originalError", "outcome": null });
        let mut reply_json = None;
        loop {
            let step = investigation.next_step(reply_json.as_deref());
            let step: Value = serde_json::from_str(&step).unwrap();
            let reply = match step["type"].as_str().unwrap() {
                "sendHttpRequest" => {
                    let body = step["body"].as_str().unwrap();
                    self.sent_bodies.push(body.to_owned());
                    let body: Value = serde_json::from_str(body).unwrap();
                    self.sent_schema = self.find_schema(&body).clone();
                    self.reply_as_provider()
                }
                "wait" | "log" => Value::Null,
                "readMemory" => json!(self.stored_memory.get(step["key"].as_str().unwrap())),
                "writeMemory" => {
                    let text = |name: &str| step[name].as_str().unwrap().to_owned();
                    self.stored_memory.insert(text("key"), text("value"));
                    Value::Null
                }
                "checkOutcome" => {
                    let fits = self.payload_fits(&step["outcome"]);
                    json!((!fits).then_some("The payload doesn't fit"))
                }
                "runTools" => items(&step["calls"])
                    .iter()
                    .map(|call| self.run_investigation_tool(call))
                    .collect(),
                "applyOutcome" => {
                    call_end = self.apply_outcome(&step["outcome"], &step["source"]);
                    Value::Null
                }
                "finished" | "failed" => return call_end,
                unknown => panic!("The core asked for an unknown step: {unknown}"),
            };
            reply_json = Some(reply.to_string());
        }
    }

    fn find_schema<'body>(&self, body: &'body Value) -> &'body Value {
        match self.provider {
            "claude" => &body["output_config"]["format"]["schema"],
            "openai" => &body["text"]["format"]["schema"],
            _ => &body["response_format"]["json_schema"]["schema"],
        }
    }

    fn reply_as_provider(&self) -> Value {
        let reply = &self.case["providerReplies"][self.sent_bodies.len() - 1];
        let reply = with_email_placeholder(reply, self.sent_bodies.last().unwrap());
        if let Some(http_error) = reply.get("httpError") {
            let headers = http_error["headers"].as_object().unwrap().iter();
            return json!({ "response": {
                "status": http_error["status"],
                "headers": headers.collect::<Vec<_>>(),
                "body": http_error["body"],
            } });
        }
        let tool_calls = items(&reply["toolCalls"]);
        let text = match reply.get("text") {
            Some(text) => text.clone(),
            None => json!(reply["answer"].to_string()),
        };
        let body = match self.provider {
            "claude" => claude_message(&text, tool_calls),
            "openai" => openai_response(&text, tool_calls),
            _ => chat_completion(&text, tool_calls),
        };
        json!({ "response": { "status": 200, "headers": [], "body": body.to_string() } })
    }

    fn payload_fits(&self, outcome: &Value) -> bool {
        let decorated_function = self.decorated_function;
        let (schema, payload) = match outcome["type"].as_str().unwrap() {
            "result" => (&decorated_function["resultSchema"], &outcome["result"]),
            "resultTool" => {
                let tool = find_named(&decorated_function["resultTools"], &outcome["toolName"]);
                (&tool["parameters"], &outcome["input"])
            }
            "error" => {
                let custom_error =
                    find_named(&decorated_function["customErrors"], &outcome["error"]);
                (
                    &custom_error["errorParameterSchema"],
                    &outcome["errorSchema"],
                )
            }
            _ => return true,
        };
        fits(schema, payload)
    }

    fn apply_outcome(&mut self, outcome: &Value, source: &Value) -> Value {
        let result = match outcome["type"].as_str().unwrap() {
            "result" => {
                let is_valid = fits(&self.decorated_function["resultSchema"], &outcome["result"]);
                is_valid.then(|| outcome["result"].clone()).ok_or(json!({}))
            }
            "resultTool" => self.run_tool("resultTools", &outcome["toolName"], &outcome["input"]),
            "error" => {
                let custom_errors = &self.decorated_function["customErrors"];
                let custom_error = find_named(custom_errors, &outcome["error"]);
                let parameter = &outcome["errorSchema"];
                if fits(&custom_error["errorParameterSchema"], parameter) {
                    Err(json!({
                        "name": custom_error["name"],
                        "parameter": parameter,
                        "propagate": custom_error["propagate"],
                    }))
                } else {
                    Err(json!({}))
                }
            }
            "cannotDetermine" => Err(reported("TrypatchCannotDetermineError", outcome)),
            "uncertain" => Err(reported("TrypatchUncertainResultError", outcome)),
            "noApplicableOutcome" => Err(reported("TrypatchNoApplicableOutcomeError", outcome)),
            unknown => panic!("The core applied an unknown outcome: {unknown}"),
        };
        let payload_fits = result != Err(json!({}));
        assert_eq!(
            jsonschema::is_valid(&self.sent_schema["properties"]["outcome"], outcome),
            payload_fits,
            "the schema sent to the provider disagrees with the consumer's schemas about {outcome}"
        );
        match result {
            Ok(value) => {
                json!({ "returns": value, "outcome": { "type": "result", "source": source } })
            }
            Err(error) => {
                let propagates = error["propagate"] == true;
                let thrown = if propagates {
                    error.clone()
                } else {
                    json!("originalError")
                };
                json!({ "throws": thrown, "outcome": { "type": "error", "source": source, "error": error } })
            }
        }
    }

    fn run_investigation_tool(&mut self, call: &Value) -> Value {
        match self.run_tool("investigationTools", &call["name"], &call["input"]) {
            Ok(output) => json!({ "output": output }),
            Err(error) => {
                let message = error["message"].as_str();
                json!({ "error": message.unwrap_or("The input doesn't fit the schema") })
            }
        }
    }

    /// Fails with `{}` when the input doesn't fit the tool's parameters.
    fn run_tool(&mut self, kind: &str, name: &Value, input: &Value) -> Result<Value, Value> {
        let tool = find_named(&self.decorated_function[kind], name);
        if !fits(&tool["parameters"], input) {
            return Err(json!({}));
        }
        let earlier_runs = self.tool_runs.iter().filter(|run| run["tool"] == *name);
        let earlier_runs = earlier_runs.count();
        self.tool_runs.push(json!({ "tool": name, "input": input }));
        let case_results = &self.case["toolResults"][name.as_str().unwrap()];
        let results = if case_results.is_null() {
            &tool["results"]
        } else {
            case_results
        };
        let results = items(results);
        let result = &results[earlier_runs.min(results.len() - 1)];
        if let Some(message) = result.get("throws") {
            return Err(json!({ "name": "ToolFailure", "message": message }));
        }
        if let Some(message) = result.get("throwsFatalError") {
            let error =
                json!({ "name": "TrypatchFatalError", "message": message, "propagate": true });
            return Err(error);
        }
        Ok(result["returns"].clone())
    }
}

fn reported(error_name: &str, outcome: &Value) -> Value {
    json!({ "name": error_name, "message": outcome["reason"] })
}

/// `error` with only the properties the case lists, since a case doesn't have to list all of them.
fn with_listed_properties(error: &Value, listed: &Value) -> Value {
    let Some(listed) = listed.as_object().filter(|_| error.is_object()) else {
        return error.clone();
    };
    let properties = listed
        .keys()
        .map(|name| (name.clone(), error[name].clone()));
    Value::Object(properties.collect())
}

/// What a case says about the store, without the parts that differ by language.
fn describe_stored_memory(stored_memory: &HashMap<String, String>) -> Value {
    let stored = stored_memory.values().next();
    let stored: Value = stored.map_or(json!({}), |text| serde_json::from_str(text).unwrap());
    let entries = items(&stored["entries"]).iter().map(|entry| {
        json!({
            "matcher": entry["matcher"],
            "builder": entry["builder"],
            "confirmations": entry["confirmations"],
            "nonMatchingCalls": items(&entry["nonMatchingCalls"]).len(),
        })
    });
    json!({ "entries": entries.collect::<Vec<_>>(), "failedEntries": [] })
}

fn run(provider: &str, decorated_function: &Value, case: &Value) -> Value {
    let mut library = SimulatedLibrary {
        provider,
        decorated_function,
        case,
        sent_bodies: Vec::new(),
        tool_runs: Vec::new(),
        sent_schema: Value::Null,
        stored_memory: HashMap::new(),
    };
    let mut call_ends = Vec::new();
    for call in items(&case["calls"]) {
        let expected = &call["expected"];
        let mut call_end = library.call(call);
        if let Some(thrown) = call_end.get_mut("throws") {
            *thrown = with_listed_properties(thrown, &expected["throws"]);
        }
        if let Some(error) = call_end["outcome"].get_mut("error") {
            *error = with_listed_properties(error, &expected["outcome"]["error"]);
        }
        call_ends.push(call_end);
    }
    let was_sent = |text: &&Value| {
        let text = text.as_str().unwrap();
        library.sent_bodies.iter().any(|body| body.contains(text))
    };
    let never_sent = items(&case["expected"]["neverSentToProvider"]).iter();
    let memory = case["options"].get("memory");
    json!({
        "memory": memory.map(|_| describe_stored_memory(&library.stored_memory)),
        "callEnds": call_ends,
        "providerRequests": library.sent_bodies.len(),
        "sentAlthoughForbidden": never_sent.filter(was_sent).collect::<Vec<_>>(),
        "toolRuns": library.tool_runs,
    })
}

#[test]
fn behaves_as_the_shared_cases_describe() {
    let decorated_function = read_spec("decoratedFunction");
    let mut differences = Vec::new();
    for topic in TOPICS {
        for case in items(&read_spec(&format!("cases/{topic}"))) {
            let name = case["name"].as_str().unwrap();
            let calls = items(&case["calls"]).iter();
            let expected = json!({
                "memory": case["expected"].get("memory"),
                "callEnds": calls.map(|call| &call["expected"]).collect::<Vec<_>>(),
                "providerRequests": case["expected"]["providerRequests"],
                "sentAlthoughForbidden": [],
                "toolRuns": case["expected"]["toolRuns"],
            });
            for provider in PROVIDERS {
                let actual = run(provider, &decorated_function, case);
                if CASES_NOT_BUILT_YET.contains(&name) {
                    if actual == expected {
                        differences.push(format!("{name}, with {provider}: passes by now"));
                    }
                } else if actual != expected {
                    differences.push(format!(
                        "{name}, with {provider}\n  expected {expected}\n  actual   {actual}"
                    ));
                }
            }
        }
    }
    assert!(differences.is_empty(), "\n{}", differences.join("\n"));
}
