import { randomUUID } from 'node:crypto'
import type { ToolSet } from 'ai'
import type { Vault } from 'flare-redact'
import { withDeadline } from '../../../../abort/withDeadline'
import { Logger } from '../../../../logger'
import { callTool } from '../../tools/tool'
import { connectMcpTools } from './mcp'
import { adaptToolsForModel } from './toolAdapter'
import type { InvestigationToolsetOptions, McpConnection } from './types'

/**
 * One failed call's investigation tools: built-in, the consumer's and MCP. Every MCP server connects when an MCP tool is
 * first needed and stays connected until `close`, so the model and other callers share the same clients.
 */
export class InvestigationToolset<C = unknown> {
    private connectedMcpServers: Promise<McpConnection> | undefined

    constructor (private readonly options: InvestigationToolsetOptions<C>) {}

    /** The tools offered to the model: their input is restored and their output redacted with `vault`. */
    async connectToolsForModel (vault: Vault | undefined): Promise<ToolSet | undefined> {
        const { tools: mcpTools } = await this.connectMcpServers()
        return adaptToolsForModel(this.options.investigationTools, this.options.toolContext, mcpTools, vault)
    }

    /** Runs the tool named `toolName` with the call's signal, without redaction; throws when no tool has that name. */
    async callByName (toolName: string, input: unknown): Promise<unknown> {
        const { investigationTools, toolContext, signal } = this.options
        const investigationTool = investigationTools?.find(candidate => candidate.name === toolName)
        if (investigationTool) {
            return await callTool(investigationTool, input, toolContext, { signal })
        }

        const execute = (await this.connectMcpServers()).tools[toolName]?.execute
        if (!execute) {
            throw new Error(`There is no investigation tool named "${toolName}"`)
        }
        // AI SDK requires a tool call id and messages, but MCP tools only read the signal. Like the model's tool calls,
        // the deadline stops waiting for a server that ignores the signal.
        return await withDeadline(
            () => Promise.resolve(execute(input, { toolCallId: randomUUID(), messages: [], context: undefined, ...signal ? { abortSignal: signal } : {} })),
            { signal },
        )
    }

    async close (): Promise<void> {
        if (this.connectedMcpServers) {
            await (await this.connectedMcpServers).close()
        }
    }

    // connectMcpTools never rejects, since it skips servers it can't reach, so the first attempt serves every later use.
    private async connectMcpServers (): Promise<McpConnection> {
        this.connectedMcpServers ??= connectMcpTools(this.options.mcpServers ?? [], this.options.signal, this.options.logger ?? new Logger())
        return await this.connectedMcpServers
    }
}
