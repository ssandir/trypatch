//! Runs the cases in `../spec` with a simulated language library that also plays the provider.
#![allow(clippy::panic, clippy::unwrap_used)]
use arbtest::arbitrary::{Result as ArbitraryResult, Unstructured};
use arbtest::arbtest;
use regex::Regex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs::read_to_string;
use trypatch_core::api::DecoratedFunction;

const PROVIDERS: [&str; 3] = ["claude", "openai", "openai-compatible"];
/// Far more than any case needs.
const MOST_STEPS_OF_ONE_CALL: usize = 200;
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

/// Without a schema, a tool or an error takes no input.
fn fits(schema: &Value, value: &Value) -> bool {
    match schema {
        Value::Null => *value == json!({}),
        schema => jsonschema::is_valid(schema, value),
    }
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
    holds_limiter_slot: bool,
    /// How a reply becomes the text the core gets.
    write_reply: &'a mut dyn FnMut(&Value) -> String,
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
        let mut investigation =
            match function.start_investigation(&(self.write_reply)(&failed_call)) {
                Ok(investigation) => investigation,
                Err(error) => return json!({ "rejectedCall": error }),
            };
        let mut call_end = json!({ "throws": "originalError", "outcome": null });
        let mut reply_json = None;
        for _ in 0..MOST_STEPS_OF_ONE_CALL {
            let step = investigation.next_step(reply_json.as_deref());
            let step: Value = serde_json::from_str(&step).unwrap();
            let reply = match step["type"].as_str().unwrap() {
                "acquireLimiterSlot" => {
                    assert!(!self.holds_limiter_slot, "one call takes only one slot");
                    self.holds_limiter_slot = true;
                    Value::Null
                }
                "releaseLimiterSlot" => {
                    self.holds_limiter_slot = false;
                    Value::Null
                }
                "sendHttpRequest" => {
                    assert!(self.holds_limiter_slot, "a request needs a slot");
                    let body = step["body"].as_str().unwrap();
                    self.sent_bodies.push(body.to_owned());
                    let body: Value = serde_json::from_str(body).unwrap();
                    let schema = self.find_schema(&body);
                    // A request to confirm an entry asks for no outcome.
                    if schema["properties"].get("outcome").is_some() {
                        self.sent_schema = schema.clone();
                    }
                    self.reply_as_provider()
                }
                "wait" | "log" => Value::Null,
                "readMemory" => {
                    json!({ "value": self.stored_memory.get(step["key"].as_str().unwrap()) })
                }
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
                    assert!(!self.holds_limiter_slot, "a result tool can be slow");
                    call_end = self.apply_outcome(&step["outcome"], &step["source"]);
                    let ran_result_tool = step["outcome"]["type"] == "resultTool";
                    let error = &call_end["outcome"]["error"];
                    json!((ran_result_tool && !error.is_null()).then(|| error.to_string()))
                }
                "finished" | "failed" => {
                    self.holds_limiter_slot = false;
                    return call_end;
                }
                unknown => panic!("The core asked for an unknown step: {unknown}"),
            };
            reply_json = Some((self.write_reply)(&reply));
        }
        panic!("the investigation doesn't end");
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
    let failed_entries = items(&stored["failedEntries"]).iter().map(|failed| {
        json!({
            "matcher": failed["matcher"],
            "builder": failed["builder"],
            "failure": failed["failure"]["type"],
        })
    });
    json!({
        "entries": entries.collect::<Vec<_>>(),
        "failedEntries": failed_entries.collect::<Vec<_>>(),
    })
}

fn run(
    provider: &str,
    decorated_function: &Value,
    case: &Value,
    write_reply: &mut dyn FnMut(&Value) -> String,
) -> Value {
    let mut library = SimulatedLibrary {
        provider,
        decorated_function,
        case,
        sent_bodies: Vec::new(),
        tool_runs: Vec::new(),
        sent_schema: Value::Null,
        stored_memory: HashMap::new(),
        holds_limiter_slot: false,
        write_reply,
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
                let actual = run(provider, &decorated_function, case, &mut Value::to_string);
                if actual != expected {
                    differences.push(format!(
                        "{name}, with {provider}\n  expected {expected}\n  actual   {actual}"
                    ));
                }
            }
        }
    }
    assert!(differences.is_empty(), "\n{}", differences.join("\n"));
}

/// `value` with some parts missing, doubled or replaced, also inside JSON that's in a string.
fn break_value(random: &mut Unstructured, value: &Value) -> ArbitraryResult<Value> {
    // Without random bytes left, every choice would be the first one.
    if random.is_empty() {
        return Ok(value.clone());
    }
    if random.ratio(1, 50)? {
        let odd_values = [
            json!(null),
            json!(true),
            json!(-1),
            json!(1.5e300),
            json!(u64::MAX),
            json!(""),
            json!("é🎉\0"),
            json!("[FR_EMAIL_0]"),
            json!([[]]),
            json!({}),
            json!({ "$trypatch": { "bytes": "%" } }),
            json!({ "$trypatch": { "timestamp": "+262142-12-31T23:59:59Z" } }),
        ];
        return random.choose(&odd_values).cloned();
    }
    match value {
        Value::Array(items) => {
            let mut broken = Vec::new();
            for item in items {
                let copies = *random.choose(&[1, 1, 1, 1, 1, 1, 1, 1, 0, 2])?;
                for _ in 0..copies {
                    broken.push(break_value(random, item)?);
                }
            }
            Ok(Value::Array(broken))
        }
        Value::Object(entries) => {
            let mut broken = serde_json::Map::new();
            for (name, entry) in entries {
                if !random.ratio(1, 50)? {
                    broken.insert(name.clone(), break_value(random, entry)?);
                }
            }
            Ok(Value::Object(broken))
        }
        Value::String(text) => match serde_json::from_str(text) {
            Ok(json @ (Value::Array(_) | Value::Object(_))) => {
                Ok(json!(break_value(random, &json)?.to_string()))
            }
            _ => break_text(random, text).map(Value::String),
        },
        other => Ok(other.clone()),
    }
}

/// `text` with one character replaced by another one, or as it is.
fn break_text(random: &mut Unstructured, text: &str) -> ArbitraryResult<String> {
    if text.is_empty() || !random.ratio(1, 20)? {
        return Ok(text.to_owned());
    }
    let mut characters: Vec<char> = text.chars().collect();
    let index = random.choose_index(characters.len())?;
    characters[index] = *random.choose(&['(', '\'', '"', '\\', '{', '0', '\0', '🎉'])?;
    Ok(characters.into_iter().collect())
}

fn write_broken_or_whole(random: &mut Unstructured, reply: &Value) -> ArbitraryResult<String> {
    // Most replies stay whole, or few investigations would get past their first steps.
    if random.is_empty() || !random.ratio(1, 4)? {
        return Ok(reply.to_string());
    }
    let broken = break_value(random, reply)?.to_string();
    break_text(random, &broken)
}

/// `ARBTEST_BUDGET_MS=60000` searches for a minute. A failure prints a seed, which `ARBTEST_SEED` repeats.
#[test]
fn never_panics_on_broken_replies() {
    let decorated_function = read_spec("decoratedFunction");
    let cases = TOPICS.map(|topic| read_spec(&format!("cases/{topic}")));
    arbtest(|random| {
        let provider = random.choose(&PROVIDERS)?;
        let topic_cases = random.choose(&cases)?;
        let case = random.choose(items(topic_cases))?;
        let mut write_reply = |reply: &Value| {
            let written = write_broken_or_whole(random, reply);
            written.unwrap_or_else(|_| reply.to_string())
        };
        run(provider, &decorated_function, case, &mut write_reply);
        Ok(())
    });
}

#[test]
fn never_panics_on_broken_options_or_mcp_tools() {
    let product = json!({ "$ref": "#/$defs/product" });
    let schema = json!({
        "type": "object",
        "properties": { "products": { "type": "array", "items": product } },
        "$defs": { "product": { "anyOf": [{ "type": "string" }, { "type": "null" }] } },
    });
    let tool = json!({ "name": "look_up", "description": "Looks up.", "parameters": schema });
    let options = json!({
        "investigationProvider": { "apiKey": "key", "baseURL": "http://localhost/v1", "model": "some-model" },
        "investigationBehavior": { "allowUncertainResult": false, "systemPrompt": "You are careful." },
        "redactConfig": { "disable": ["email"], "terms": ["price"], "patterns": [{ "id": "sku", "pattern": "sku-[0-9]+" }] },
        "resultSchema": schema,
        "customErrors": [{ "name": "OutOfStock", "errorParameterSchema": schema }],
        "investigationTools": [tool],
        "resultTools": [tool],
        "mcpServers": [{ "name": "logs", "allowedTools": ["query"] }, { "name": "db" }],
        "memory": { "namespace": "prices", "confirmationsRequired": 2 },
    });
    let mcp_tools = json!([{ "name": "query", "description": "Queries.", "inputSchema": schema }]);
    let mcp_tools = json!({ "logs": mcp_tools, "db": mcp_tools });
    let failed_call = json!({
        "functionKind": "function",
        "functionName": "getQuote",
        "startedAt": "2026-12-24T10:00:00.000Z",
        "durationMs": 12,
        "arguments": "",
        "error": "",
        "data": { "error": {}, "args": [] },
    });
    arbtest(|random| {
        let mut options = options.clone();
        options["investigationProvider"]["provider"] = json!(random.choose(&PROVIDERS)?);
        let Ok(function) = DecoratedFunction::new(&write_broken_or_whole(random, &options)?) else {
            return Ok(());
        };
        let investigation = function.start_investigation(&failed_call.to_string());
        let mut investigation = investigation.unwrap();
        let mut step = investigation.next_step(None);
        // The first request comes after these steps, and it already has all the options and tools in it.
        while !step.contains("sendHttpRequest") && !step.contains(r#""type":"failed""#) {
            let parsed_step: Value = serde_json::from_str(&step).unwrap();
            let reply = match parsed_step["type"].as_str().unwrap() {
                "connectMcpServers" => write_broken_or_whole(random, &mcp_tools)?,
                "readMemory" => json!({ "value": null }).to_string(),
                _ => Value::Null.to_string(),
            };
            step = investigation.next_step(Some(&reply));
        }
        Ok(())
    });
}
