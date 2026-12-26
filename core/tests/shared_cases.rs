//! Runs the cases in `../spec` with a simulated language library that also plays Claude.
#![allow(clippy::unwrap_used)]
use serde_json::{Value, json};
use std::fs::read_to_string;
use trypatch_core::api::DecoratedFunction;

/// What the core can't do yet.
const TOPICS_NOT_BUILT_YET: [&str; 3] = ["memory", "redaction", "tools"];
const CASES_NOT_BUILT_YET: [&str; 2] = [
    "retries when the provider is overloaded",
    "gives up after two retries",
];
const TOPICS: [&str; 5] = ["memory", "outcomes", "providerErrors", "redaction", "tools"];

fn read_spec(path: &str) -> Value {
    let spec = concat!(env!("CARGO_MANIFEST_DIR"), "/../spec");
    serde_json::from_str(&read_to_string(format!("{spec}/{path}.json")).unwrap()).unwrap()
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

struct SimulatedLibrary<'a> {
    decorated_function: &'a Value,
    case: &'a Value,
    provider_requests: usize,
    tool_runs: Vec<Value>,
    sent_schema: Value,
}

impl SimulatedLibrary<'_> {
    fn core_options(&self) -> Value {
        let mut provider = json!({ "provider": "claude", "apiKey": "key" });
        if let Some(changed) = self.case["options"]["investigationProvider"].as_object() {
            provider.as_object_mut().unwrap().extend(changed.clone());
        }
        let behavior = self.case["options"].get("investigationBehavior");
        json!({
            "investigationProvider": provider,
            "investigationBehavior": behavior.unwrap_or(&json!({})),
            "resultSchema": self.decorated_function["resultSchema"],
            "customErrors": without_property(&self.decorated_function["customErrors"], "propagate"),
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
                    let body: Value = serde_json::from_str(body).unwrap();
                    self.sent_schema = body["output_config"]["format"]["schema"].clone();
                    self.reply_as_claude()
                }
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

    fn reply_as_claude(&mut self) -> Value {
        let reply = &self.case["providerReplies"][self.provider_requests];
        self.provider_requests += 1;
        if let Some(http_error) = reply.get("httpError") {
            return json!({ "response": { "status": http_error["status"], "body": http_error["body"] } });
        }
        let text = match reply.get("text") {
            Some(text) => text.clone(),
            None => json!(reply["answer"].to_string()),
        };
        let body = json!({
            "id": "msg_1",
            "type": "message",
            "role": "assistant",
            "model": "claude-sonnet-5",
            "content": [{ "type": "text", "text": text }],
            "stop_reason": "end_turn",
            "stop_sequence": null,
            "usage": { "input_tokens": 1, "output_tokens": 1 },
        });
        json!({ "response": { "status": 200, "body": body.to_string() } })
    }

    fn apply_outcome(&mut self, outcome: &Value, source: &Value) -> Value {
        let result = match outcome["type"].as_str().unwrap() {
            "result" => {
                let is_valid = fits(&self.decorated_function["resultSchema"], &outcome["result"]);
                is_valid.then(|| outcome["result"].clone()).ok_or(json!({}))
            }
            "resultTool" => self.run_result_tool(outcome),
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
            jsonschema::is_valid(&self.sent_schema, &json!({ "outcome": outcome })),
            payload_fits,
            "the schema sent to Claude disagrees with the consumer's schemas about {outcome}"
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

    fn run_result_tool(&mut self, outcome: &Value) -> Result<Value, Value> {
        let (name, input) = (&outcome["toolName"], &outcome["input"]);
        let tool = find_named(&self.decorated_function["resultTools"], name);
        if !fits(&tool["parameters"], input) {
            return Err(json!({}));
        }
        self.tool_runs.push(json!({ "tool": name, "input": input }));
        let case_results = &self.case["toolResults"][name.as_str().unwrap()];
        let results = if case_results.is_null() {
            &tool["results"]
        } else {
            case_results
        };
        let result = &results[0];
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

fn run(decorated_function: &Value, case: &Value) -> Value {
    let mut library = SimulatedLibrary {
        decorated_function,
        case,
        provider_requests: 0,
        tool_runs: Vec::new(),
        sent_schema: Value::Null,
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
    json!({
        "callEnds": call_ends,
        "providerRequests": library.provider_requests,
        "toolRuns": library.tool_runs,
    })
}

#[test]
fn behaves_as_the_shared_cases_describe() {
    let decorated_function = read_spec("decoratedFunction");
    let mut differences = Vec::new();
    for topic in TOPICS {
        if TOPICS_NOT_BUILT_YET.contains(&topic) {
            continue;
        }
        for case in items(&read_spec(&format!("cases/{topic}"))) {
            let name = case["name"].as_str().unwrap();
            if CASES_NOT_BUILT_YET.contains(&name) {
                continue;
            }
            let calls = items(&case["calls"]).iter();
            let expected = json!({
                "callEnds": calls.map(|call| &call["expected"]).collect::<Vec<_>>(),
                "providerRequests": case["expected"]["providerRequests"],
                "toolRuns": case["expected"]["toolRuns"],
            });
            let actual = run(&decorated_function, case);
            if actual != expected {
                differences.push(format!(
                    "{name}\n  expected {expected}\n  actual   {actual}"
                ));
            }
        }
    }
    assert!(differences.is_empty(), "\n{}", differences.join("\n"));
}
