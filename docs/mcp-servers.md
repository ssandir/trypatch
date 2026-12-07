---
title: MCP servers
---

# MCP servers

{@linkcode AiInvestigationOptions.mcpServers | mcpServers} connects the investigation to [MCP](https://modelcontextprotocol.io) servers, and the AI calls their tools like `investigationTools`. You define the servers; trypatch ships no presets.

{@includeCode ../examples/mcp-servers.ts#mcp-servers}

## Behavior

- **Recommended: read-only tools.** The AI decides which tools to call, and MCP servers often expose tools that change things (`delete_*`, `create_*`). Narrow each server with `allowedTools`; trypatch doesn't enforce it.
- **Auth** goes in {@linkcode McpRemoteServerConfig.headers | headers} (static, or a function for short-lived tokens or client-credentials OAuth) or a stdio server's `env`. Interactive OAuth isn't supported: nobody is around to complete a browser login when an error fires on a server.
- **Connection lifetime:** servers connect the first time an investigation needs an MCP tool (including a remembered builder's tool step) and close when it ends, so a stdio server is a new process per investigated failure.
- **Unavailable servers don't fail the investigation.** A server that won't connect, or whose `headers` function throws, is logged as a warning and skipped. The AI works with the tools it has, and can pick a fallback outcome if they aren't enough.
- MCP tools share `maxToolIterations`, `timeoutMs` (which also covers connecting) and redaction with `investigationTools`. Tool descriptions are sent unredacted.
- Invalid server config (bad or duplicate names, credentials in a URL) throws {@link TrypatchConfigError} when the decorator is applied.

## Reading your repository

A repository MCP server, such as GitHub's, lets the AI read the source behind a failure. {@linkcode TrypatchAiOptions.deployContext | deployContext} tells it which repository and commit to read:

{@includeCode ../examples/mcp-servers.ts#repository}

- The default prompt shows the repository and commit, and every callback, custom `prompt` and `investigate` gets them as {@linkcode InvestigationContext.deployContext | ctx.deployContext}.
- GitHub's code search only covers the default branch. `get_file_contents` reads a file at the deployed commit.
- When compiled files ship with source maps (`sourceMap` or `inlineSourceMap` in `tsconfig.json`), the default prompt's stack frames also show the original source location, as the map names it. The AI finds that file in the repository by the end of its path. No `--enable-source-maps` is needed: trypatch reads the maps only when an investigation starts.
- GitHub's `get_repository_tree` lists every path at a commit. It's in the `git` toolset, which GitHub's server leaves off by default.
- A repository URL with credentials, or an empty commit, throws {@link TrypatchConfigError} when the decorator is applied.

## Why trypatch connects itself

OpenAI and Anthropic can connect to MCP servers from their own cloud. trypatch connects locally instead:

- **Internal servers work.** Hosted MCP only reaches the public internet, and the servers most useful for investigating errors (internal Grafana, databases, internal APIs) usually aren't on it.
- **stdio works.** Hosted MCP only supports remote servers.
- **Redaction applies.** Hosted tool calls go straight between the provider and the server, out of `redactConfig`'s reach, and your MCP credentials would go to the provider.
- **Limits apply.** Hosted tool calls happen inside one API call, out of reach of `maxToolIterations` and the deadline.
- **One behavior everywhere.** `openai-compatible` has no hosted MCP, and Anthropic's connector only takes a single bearer token.
