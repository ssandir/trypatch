import { createMCPClient, type MCPClient } from '@ai-sdk/mcp'
import { withDeadline } from '../abort/withDeadline'
import { buildTransport } from '../investigation/aiInvestigation/mcp/transport'
import type { McpServerConfig } from '../investigation/aiInvestigation/mcp/types'
import type { Logger } from '../logger'
import type { McpTool } from './types'

/** The connections to the consumer's MCP servers during one investigation. */
export class McpConnections {
    private readonly clientsByServer = new Map<string, MCPClient>()

    constructor (
        private readonly servers: McpServerConfig[],
        private readonly logger: Logger | undefined,
        private readonly signal: AbortSignal | undefined,
    ) {}

    /** Resolves with the tools of each server by its name, without the servers it logged as unavailable. */
    async connect (): Promise<Record<string, McpTool[]>> {
        const toolsByServer: Record<string, McpTool[]> = {}
        await Promise.all(this.servers.map(async (server) => {
            try {
                // A consumer's `headers` function can hang, and doesn't get the signal.
                toolsByServer[server.name] = await withDeadline(signal => this.connectServer(server, signal), { signal: this.signal })
            } catch (error) {
                this.logger?.warn(`MCP server "${server.name}" is unavailable and was skipped`, error)
            }
        }))
        return toolsByServer
    }

    private async connectServer (server: McpServerConfig, signal: AbortSignal): Promise<McpTool[]> {
        const client = await createMCPClient({
            transport: await buildTransport(server),
            clientName: '@ssandir/trypatch',
            initializationOptions: { signal },
        })
        // Before listing its tools, so that `close` also closes a server that fails to list them.
        this.clientsByServer.set(server.name, client)
        return await listAllTools(client, signal)
    }

    /** Throws the server's message when the tool failed. */
    async callTool (serverName: string, toolName: string, input: Record<string, unknown>): Promise<unknown> {
        const client = this.clientsByServer.get(serverName)
        if (client === undefined) {
            throw new Error(`The MCP server ${serverName} isn't connected`)
        }
        const result = await client.callTool({
            name: toolName,
            arguments: input,
            ...this.signal && { options: { signal: this.signal } },
        })
        if (result.isError) {
            throw new Error(joinTexts(result.content) || 'The tool failed without saying why')
        }
        return { content: result.content, structuredContent: result.structuredContent }
    }

    async close (): Promise<void> {
        await Promise.all([...this.clientsByServer].map(async ([serverName, client]) => {
            try {
                await client.close()
            } catch (error) {
                this.logger?.warn(`Failed to close MCP client for server "${serverName}"`, error)
            }
        }))
    }
}

async function listAllTools (client: MCPClient, signal: AbortSignal): Promise<McpTool[]> {
    const allTools: McpTool[] = []
    let cursor: string | undefined
    do {
        const { tools, nextCursor } = await client.listTools({ ...cursor !== undefined && { params: { cursor } }, options: { signal } })
        allTools.push(...tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })))
        cursor = nextCursor
    } while (cursor !== undefined)
    return allTools
}

function joinTexts (content: unknown): string {
    return Array.isArray(content)
        ? content.map((part: { text?: unknown }) => part.text).filter(text => typeof text === 'string').join('\n')
        : ''
}
