# MCP servers

[`mcp_servers`][AiInvestigation.mcp_servers] connects the investigation to [MCP](https://modelcontextprotocol.io) servers, and the AI calls their tools like investigation tools. A [`McpServer`][McpServer] is a name and a function that creates a `Client` of the [`mcp`](https://pypi.org/project/mcp/) library, which is installed with trypatch.

<<< ../examples/mcp_servers.py#mcp-servers

## Behavior

- **Read-only tools.** The AI decides which tools to call, and MCP servers often have tools that change things (`delete_*`, `create_*`). [`allowed_tools`][McpServer.allowed_tools] limits each server; without it, the AI can call all of them.
- **A new client each time.** [`connect`][McpServer.connect] is called at most once for each failed call, because a `Client` can only be used once. So it can also read a token that expires.
- **Connections are short.** Servers are connected when the AI is first asked, or when a remembered outcome calls one of their tools, and closed when the investigation ends. A server that runs as a process starts anew for each investigated call.
- **Unavailable servers don't end the investigation.** When a server can't be reached, or `connect` raises, a warning is logged and the AI works with the tools it has.
- **A tool's error goes to the AI**, as with an investigation tool.
- `max_tool_iterations`, `timeout_ms` (also while connecting) and redaction apply as for investigation tools. Tool descriptions are sent as they are.

## Kinds of servers

`Client` accepts:

- a URL, for a server with streamable HTTP
- `StdioServerParameters`, for a server that runs as a process
- a transport of the `mcp` library, such as `sse_client(url)`

## Reading your repository

With an MCP server for repositories, such as GitHub's, the AI can read the code behind a failure. [`deploy_context`][DeployContext] tells it which repository and commit to read:

<<< ../examples/mcp_servers.py#repository

- The default prompt shows the repository and the commit, and callbacks get them as [`failed_call.deploy_context`][FailedCall.deploy_context].
- GitHub's code search only covers the default branch. `get_file_contents` reads a file at the deployed commit.
- GitHub's `get_repository_tree` lists every path at a commit. It's in the `git` toolset, which GitHub's server leaves off by default.

## Why trypatch connects itself

OpenAI and Anthropic can also connect to MCP servers from their own cloud. trypatch connects from your process instead:

- **Internal servers work.** The provider's cloud only reaches servers on the internet.
- **Servers that run as a process work.**
- **Redaction applies.** Otherwise a tool's output would go straight to the provider, and so would your credentials for the server.
- **Limits apply.** Otherwise `max_tool_iterations` and `timeout_ms` couldn't count or stop tool calls.
