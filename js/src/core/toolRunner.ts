import { createReadCallContextTool } from '../investigation/aiInvestigation/tools/builtin/safeToolbox/readCallContext'
import { callTool } from '../investigation/aiInvestigation/tools/tool'
import type { Logger } from '../logger'
import type { Schema } from '../schema/types'
import type { AiInvestigationOptions, InvestigationContext, InvestigationTool } from '../types'
import { convertToCoreValue } from './convertToCoreValue'
import { McpConnections } from './mcpConnections'
import type { McpTool, ToolCall, ToolReply } from './types'

/** Runs the tools the AI calls in one investigation. */
export class ToolRunner<C> {
    private readonly tools: InvestigationTool<C>[]
    private readonly toolContext: C | undefined
    private readonly mcpConnections: McpConnections

    /** `ctx` has the arguments after `sanitizeArgs`, because the AI can read them with `read_call_context`. */
    constructor (
        ctx: InvestigationContext,
        { investigationTools = [], mcpServers = [], toolContext }: AiInvestigationOptions<Schema, C>,
        logger: Logger | undefined,
        private readonly signal: AbortSignal | undefined,
    ) {
        this.tools = [createReadCallContextTool({ error: ctx.error, args: ctx.args }), ...investigationTools]
        this.toolContext = toolContext
        this.mcpConnections = new McpConnections(mcpServers, logger, signal)
    }

    async connectMcpServers (): Promise<Record<string, McpTool[]>> {
        return await this.mcpConnections.connect()
    }

    /** One reply for each call, in the same order. A failed tool is a reply too, because the AI can try something else. */
    async runAll (calls: ToolCall[]): Promise<ToolReply[]> {
        return await Promise.all(calls.map(async (call) => {
            try {
                return { output: convertToCoreValue(await this.run(call)) }
            } catch (error) {
                return { error: String(error) }
            }
        }))
    }

    private async run ({ mcpServer, name, input }: ToolCall): Promise<unknown> {
        if (mcpServer !== undefined) {
            return await this.mcpConnections.callTool(mcpServer, name, input)
        }
        const tool = this.tools.find(candidate => candidate.name === name)
        if (tool === undefined) {
            throw new Error(`There is no tool named ${name}`)
        }
        return await callTool(tool, input, this.toolContext, { signal: this.signal })
    }

    /** Closes the connections to the MCP servers. */
    async close (): Promise<void> {
        await this.mcpConnections.close()
    }
}
