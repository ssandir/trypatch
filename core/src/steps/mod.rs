//! The steps the core can ask the language library for.
pub mod stepped_investigation;

use crate::outcome::{Outcome, OutcomeSource};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Step {
    /// The reply is an [`HttpReply`].
    SendHttpRequest(HttpRequest),
    /// The reply is `null`, once this much time has passed.
    Wait { milliseconds: u128 },
    /// Check each input with the tool's own schema and run the tools, at the same time where possible. The reply is a list
    /// with one [`ToolReply`] for each call, in the same order.
    RunTools { calls: Vec<ToolCall> },
    /// Check the outcome's payload with the consumer's schemas, run its result tool, and report how the call ends. The
    /// reply is `null`.
    ApplyOutcome {
        outcome: Outcome,
        source: OutcomeSource,
    },
    /// The last step after an applied outcome.
    Finished,
    /// The last step when there is no outcome, so the call throws its original error.
    Failed { message: String },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HttpReply {
    Response {
        status: u16,
        headers: Vec<(String, String)>,
        body: String,
    },
    /// No response arrived, and this is why.
    NoResponse(String),
}

#[derive(Debug, PartialEq, Serialize)]
pub struct ToolCall {
    pub name: String,
    pub input: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolReply {
    Output(Value),
    /// Shown to the model, which can then try something else.
    Error(String),
}
