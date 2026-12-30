//! Offers the tools of the consumer's MCP servers to the model.
use super::tools::{OfferedTool, ToolRunner};
use crate::options::{InvestigationTool, McpServer};
use crate::providers::{LONGEST_TOOL_NAME, is_allowed_in_tool_name};
use crate::steps::McpTool;
use crate::steps::stepped_investigation::LanguageLibrary;

pub async fn connect_and_list_mcp_tools(
    library: &LanguageLibrary,
    servers: &[McpServer],
) -> Result<Vec<OfferedTool>, String> {
    let mut offered_tools = Vec::new();
    if servers.is_empty() {
        return Ok(offered_tools);
    }
    let mut tools_by_server = library.connect_mcp_servers().await?;
    for server in servers {
        // The library has already logged why a server isn't in its reply.
        let Some(tools) = tools_by_server.remove(&server.name) else {
            continue;
        };
        warn_about_missing_tools(library, server, &tools).await?;
        for tool in tools {
            if is_allowed(server, &tool) {
                offered_tools.push(offer_mcp_tool(server, tool)?);
            }
        }
    }
    Ok(offered_tools)
}

async fn warn_about_missing_tools(
    library: &LanguageLibrary,
    server: &McpServer,
    tools: &[McpTool],
) -> Result<(), String> {
    let allowed_tools = server.allowed_tools.iter().flatten();
    let missing_tools: Vec<_> = allowed_tools
        .filter(|name| !tools.iter().any(|tool| tool.name == **name))
        .map(String::as_str)
        .collect();
    if missing_tools.is_empty() {
        return Ok(());
    }
    let message = format!(
        "The MCP server {} doesn't have these allowed tools: {}",
        server.name,
        missing_tools.join(", ")
    );
    library.log_warning(message).await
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
