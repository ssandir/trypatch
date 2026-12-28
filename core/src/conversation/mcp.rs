//! Offers the tools of the consumer's MCP servers to the model.
use super::tools::{OfferedTool, ToolRunner};
use crate::options::{InvestigationTool, McpServer};
use crate::providers::{LONGEST_TOOL_NAME, is_allowed_in_tool_name};
use crate::steps::McpTool;
use crate::steps::stepped_investigation::LanguageLibrary;

pub async fn offer_mcp_tools(
    library: &LanguageLibrary,
    servers: &[McpServer],
) -> Result<Vec<OfferedTool>, String> {
    let mut offered_tools = Vec::new();
    if servers.is_empty() {
        return Ok(offered_tools);
    }
    let mut tools_by_server = library.connect_mcp_servers().await?;
    for server in servers {
        // A server the library couldn't reach isn't in the reply.
        let tools = tools_by_server.remove(&server.name).unwrap_or_default();
        for tool in tools {
            if is_allowed(server, &tool) {
                offered_tools.push(offer_mcp_tool(server, tool)?);
            }
        }
    }
    Ok(offered_tools)
}

fn is_allowed(server: &McpServer, tool: &McpTool) -> bool {
    let allowed_tools = server.allowed_tools.as_ref();
    allowed_tools.is_none_or(|names| names.contains(&tool.name))
}

/// The server's name in front keeps apart tools that have the same name on two servers.
fn offer_mcp_tool(server: &McpServer, tool: McpTool) -> Result<OfferedTool, String> {
    // MCP allows more characters than providers do, such as the dot in `issues.list`.
    let allowed_name = tool
        .name
        .replace(|character| !is_allowed_in_tool_name(character), "_");
    let offered_name = format!("{}__{allowed_name}", server.name);
    if offered_name.len() > LONGEST_TOOL_NAME {
        return Err(format!(
            "The MCP tool name {offered_name} is longer than {LONGEST_TOOL_NAME} characters, so its server needs a \
            shorter name"
        ));
    }
    Ok(OfferedTool {
        definition: InvestigationTool {
            name: offered_name,
            description: tool.description.unwrap_or_default(),
            parameters: Some(tool.input_schema),
        },
        runner: ToolRunner::Library {
            mcp_server: Some(server.name.clone()),
            name: tool.name,
        },
    })
}
