//! The steps the core can ask the language library for.
pub mod stepped_investigation;

use crate::outcome::{Outcome, OutcomeSource};
use serde::{Deserialize, Serialize};

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Step {
    /// The reply is an [`HttpReply`].
    SendHttpRequest(HttpRequest),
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

#[derive(Debug, PartialEq, Serialize)]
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
        body: String,
    },
    /// No response arrived, and this is why.
    NoResponse(String),
}
