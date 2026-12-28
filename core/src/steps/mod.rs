//! The steps the core can ask the language library for. `core/AGENTS.md` has the rules that apply to all of them.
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
    /// Wait until the consumer's limiter gives this call a slot, and end the investigation when it gives none. The reply is
    /// `null`, at once when there is no limiter.
    AcquireLimiterSlot,
    /// Give the slot back, so the next call can have it, also when the investigation ends before this step. The reply is
    /// `null`.
    ReleaseLimiterSlot,
    /// Write the message to the consumer's logger. The reply is `null`.
    Log { level: LogLevel, message: String },
    /// Connect to the consumer's MCP servers, and close the connections when the investigation ends, also when it ends early.
    /// The reply has a list of all the [`McpTool`]s of each server, by the server's name; log and leave out a server that
    /// can't be reached.
    ConnectMcpServers,
    /// Check each input with the tool's own schema and run the tools, at the same time where possible. The reply is a list
    /// with one [`ToolReply`] for each call, in the same order.
    RunTools { calls: Vec<ToolCall> },
    /// Read the text last written for the key, from the consumer's store, or without one from a map that belongs to this
    /// decorated function alone. The reply is a [`ReadMemoryReply`].
    ReadMemory { key: String },
    /// Replace what the key had, in the same place. The reply is `null`, or a text that says why the store failed.
    WriteMemory { key: String, value: String },
    /// Check the outcome's payload with the consumer's schemas, but don't run its result tool or report it. The reply is
    /// `null` when it fits, otherwise a text that says what's wrong.
    CheckOutcome { outcome: Outcome },
    /// Check the outcome's payload with the consumer's schemas, run its result tool, and report how the call ends, also when
    /// one of these fails. The reply is `null`, or a text that says why the result tool failed.
    ApplyOutcome {
        outcome: Outcome,
        source: OutcomeSource,
    },
    /// The last step after an applied outcome, so the call can end now.
    Finished,
    /// The last step when there is no outcome: log the message as an error, and let the call throw its original error.
    Failed { message: String },
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LogLevel {
    Warn,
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

/// A tool as its MCP server lists it. Properties that aren't here are ignored.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTool {
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Value,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    /// Left out for the consumer's own tools and for the built-in `read_call_context`, which the language library runs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_server: Option<String>,
    pub name: String,
    pub input: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolReply {
    /// `null` when the tool returned nothing. A value JSON doesn't have, such as a date, is written as
    /// `{ "$trypatch": … }`, as in the failed call.
    Output(Value),
    /// Shown to the model, which can then try something else.
    Error(String),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReadMemoryReply {
    /// `null` when nothing was written for the key yet.
    Value(Option<String>),
    /// Why the store failed.
    Error(String),
}
