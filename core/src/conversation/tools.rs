//! Offers tools to the model and runs the ones it calls.
use super::mcp::offer_mcp_tools;
use crate::options::{InvestigationTool, Options};
use crate::providers::ModelToolCall;
use crate::steps::stepped_investigation::LanguageLibrary;
use crate::steps::{ToolCall, ToolReply};

pub struct OfferedTool {
    /// What the model sees.
    pub definition: InvestigationTool,
    /// `None` for the consumer's own tool.
    pub mcp_server: Option<String>,
    /// Differs from the name the model sees for an MCP tool, which has its server's name in front.
    pub name_in_library: String,
}

pub async fn offer_tools(
    library: &LanguageLibrary,
    options: &Options,
) -> Result<Vec<OfferedTool>, String> {
    let own_tools = options.investigation_tools.iter().map(|tool| OfferedTool {
        definition: tool.clone(),
        mcp_server: None,
        name_in_library: tool.name.clone(),
    });
    let mut offered_tools: Vec<_> = own_tools.collect();
    for mcp_tool in offer_mcp_tools(library, &options.mcp_servers).await? {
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

/// One reply for each call, in the same order. A call no tool can run gets an error, so the model can try another.
pub async fn run_tools(
    library: &LanguageLibrary,
    offered_tools: &[OfferedTool],
    calls: Vec<ModelToolCall>,
) -> Result<Vec<ToolReply>, String> {
    // `None` until the library answers the call.
    let mut replies = Vec::new();
    let mut library_calls = Vec::new();
    for call in calls {
        match to_library_call(offered_tools, call) {
            Ok(library_call) => {
                replies.push(None);
                library_calls.push(library_call);
            }
            Err(message) => replies.push(Some(ToolReply::Error(message))),
        }
    }
    let mut library_replies = Vec::new().into_iter();
    if !library_calls.is_empty() {
        library_replies = library.run_tools(library_calls).await?.into_iter();
    }
    replies
        .into_iter()
        .map(|reply| reply.or_else(|| library_replies.next()))
        .collect::<Option<_>>()
        .ok_or_else(|| "The language library sent too few tool replies".to_owned())
}

fn to_library_call(offered_tools: &[OfferedTool], call: ModelToolCall) -> Result<ToolCall, String> {
    let ModelToolCall { name, input } = call;
    let Some(tool) = find_tool(offered_tools, &name) else {
        return Err(format!("There is no tool named {name}"));
    };
    if !input.is_object() {
        return Err(format!("The input for {name} isn't a JSON object"));
    }
    Ok(ToolCall {
        mcp_server: tool.mcp_server.clone(),
        name: tool.name_in_library.clone(),
        input,
    })
}
