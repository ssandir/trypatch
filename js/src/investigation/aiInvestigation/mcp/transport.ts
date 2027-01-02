import type { MCPClientConfig } from '@ai-sdk/mcp'
import { Experimental_StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio'
import type { McpServerConfig } from './types'

export async function buildTransport (server: McpServerConfig): Promise<MCPClientConfig['transport']> {
    if (server.type === 'stdio') {
        return new Experimental_StdioMCPTransport({
            command: server.command,
            ...server.args ? { args: server.args } : {},
            ...server.env ? { env: server.env } : {},
            ...server.cwd ? { cwd: server.cwd } : {},
        })
    }

    // Called per connect so short-lived tokens are fresh; a throw makes this server unavailable like a refused connection.
    const headers = typeof server.headers === 'function' ? await server.headers() : server.headers

    return {
        type: server.type,
        url: server.url,
        redirect: 'error',
        ...headers ? { headers } : {},
        ...server.fetch ? { fetch: server.fetch } : {},
    }
}
