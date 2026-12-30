//! Offers tools to the model and runs the ones it calls.
use super::built_in_tools::{CoreTool, build_test_cel_expression_tool, list_built_in_tools};
use super::mcp::connect_and_list_mcp_tools;
use super::redaction::ConversationRedactor;
use crate::expressions::CallVariables;
use crate::options::{InvestigationTool, Options};
use crate::providers::ModelToolCall;
use crate::steps::stepped_investigation::LanguageLibrary;
use crate::steps::{ToolCall, ToolReply};
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::sync::OnceLock;

pub struct OfferedTool {
    /// What the model sees.
    pub definition: InvestigationTool,
    pub runner: ToolRunner,
}

pub enum ToolRunner {
    Core(CoreTool),
    Library {
        /// `None` for a tool that isn't an MCP server's.
        mcp_server: Option<String>,
        /// Differs from the name the model sees for an MCP tool, which has its server's name in front.
        name: String,
    },
}

async fn connect_and_list_all_tools(
    library: &LanguageLibrary,
    options: &Options,
    call_variables: Option<CallVariables>,
) -> Result<Vec<OfferedTool>, String> {
    let own_tools = options.investigation_tools.iter().map(|tool| OfferedTool {
        definition: tool.clone(),
        runner: ToolRunner::Library {
            mcp_server: None,
            name: tool.name.clone(),
        },
    });
    let mut offered_tools = Vec::new();
    if options.investigation_behavior.allow_safe_toolbox {
        offered_tools = list_built_in_tools();
    }
    // The model can't check what it writes for memory without this tool, so `allow_safe_toolbox` doesn't remove it.
    offered_tools.extend(call_variables.map(build_test_cel_expression_tool));
    offered_tools.extend(own_tools);
    for mcp_tool in connect_and_list_mcp_tools(library, &options.mcp_servers).await? {
        let name = &mcp_tool.definition.name;
        if find_tool(&offered_tools, name).is_some() {
            return Err(format!(
                "The MCP tool {name} has the same name as another tool"
            ));
        }
        offered_tools.push(mcp_tool);
    }
    Ok(offered_tools)
}

fn find_tool<'a>(offered_tools: &'a [OfferedTool], name: &str) -> Option<&'a OfferedTool> {
    let mut offered_tools = offered_tools.iter();
    offered_tools.find(|tool| tool.definition.name == name)
}

/// The tools of one failed call's investigation.
pub struct Toolset<'a> {
    library: &'a LanguageLibrary,
    options: &'a Options,
    call_failed_at: DateTime<Utc>,
    /// `None` when memory is off.
    call_variables: Option<CallVariables>,
    /// Empty until they're first needed, because offering them connects to the MCP servers.
    offered_tools: OnceLock<Vec<OfferedTool>>,
}

impl<'a> Toolset<'a> {
    pub fn new(
        library: &'a LanguageLibrary,
        options: &'a Options,
        call_failed_at: DateTime<Utc>,
        call_variables: Option<CallVariables>,
    ) -> Self {
        Self {
            library,
            options,
            call_failed_at,
            call_variables,
            offered_tools: OnceLock::new(),
        }
    }

    pub async fn get_or_connect_offered_tools(&self) -> Result<&[OfferedTool], String> {
        if let Some(offered_tools) = self.offered_tools.get() {
            return Ok(offered_tools);
        }
        let call_variables = self.call_variables.clone();
        let offered_tools =
            connect_and_list_all_tools(self.library, self.options, call_variables).await?;
        Ok(self.offered_tools.get_or_init(|| offered_tools))
    }

    /// One reply for each call, in the same order. A call no tool can run gets an error, so the model can try another.
    pub async fn run(
        &self,
        calls: Vec<ModelToolCall>,
        redactor: &mut ConversationRedactor,
    ) -> Result<Vec<ToolReply>, String> {
        let offered_tools = self.get_or_connect_offered_tools().await?;
        // `None` until the library answers the call.
        let mut replies = Vec::new();
        let mut library_calls = Vec::new();
        for ModelToolCall { name, input } in calls {
            let reply = match find_runner(offered_tools, &name, &input) {
                Ok(ToolRunner::Core(core_tool)) => Some(
                    core_tool
                        .run(self.library, input, self.call_failed_at, redactor)
                        .await?,
                ),
                Ok(ToolRunner::Library { mcp_server, name }) => {
                    library_calls.push(ToolCall {
                        mcp_server: mcp_server.clone(),
                        name: name.clone(),
                        input,
                    });
                    None
                }
                Err(message) => Some(ToolReply::Error(message)),
            };
            replies.push(reply);
        }
        // After the core's own tools, so these calls see what changed during a wait.
        let mut library_replies = Vec::new().into_iter();
        if !library_calls.is_empty() {
            library_replies = self.library.run_tools(library_calls).await?.into_iter();
        }
        replies
            .into_iter()
            .map(|reply| reply.or_else(|| library_replies.next()))
            .collect::<Option<_>>()
            .ok_or_else(|| "The language library sent too few tool replies".to_owned())
    }
}

fn find_runner<'a>(
    offered_tools: &'a [OfferedTool],
    name: &str,
    input: &Value,
) -> Result<&'a ToolRunner, String> {
    let Some(tool) = find_tool(offered_tools, name) else {
        return Err(format!("There is no tool named {name}"));
    };
    if !input.is_object() {
        return Err(format!("The input for {name} isn't a JSON object"));
    }
    Ok(&tool.runner)
}
