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
    /// Connect to the consumer's MCP servers, and close the connections after the last step. The reply has a list of all
    /// the [`McpTool`]s of each server, by the server's name; log and leave out a server that can't be reached.
    ConnectMcpServers,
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
    /// Left out for the consumer's own tool.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_server: Option<String>,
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
