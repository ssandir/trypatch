import { createMCPClient, type MCPClient } from '@ai-sdk/mcp'
import { jsonSchema, tool, type ToolSet } from 'ai'
import { z } from 'zod/v4'
import { defineTool } from '../../tools'
import { InvestigationToolset } from './investigationToolset'

jest.mock('@ai-sdk/mcp', () => ({ createMCPClient: jest.fn() }))

describe('InvestigationToolset', () => {
    const grafana = { name: 'grafana', type: 'http', url: 'https://mcp.internal/grafana' } as const
    const loki = { name: 'loki', type: 'http', url: 'https://mcp.internal/loki' } as const
    const queryLogs = jest.fn((input: { query: string }) => ({ lines: [`log for ${input.query}`] }))
    const lookupOrder = jest.fn((input: { orderId: string }, context?: { region: string }) => ({ orderId: input.orderId, region: context?.region }))
    const orderTool = defineTool({
        name: 'lookup_order',
        description: 'Look up an order',
        parameters: z.object({ orderId: z.string() }),
        execute: lookupOrder,
    })

    function queryLogsTool (): ToolSet[string] {
        return tool({
            description: 'Query logs',
            inputSchema: jsonSchema<{ query: string }>({ type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }),
            execute: queryLogs,
        })
    }

    function mockClient (tools: ToolSet): MCPClient & { close: jest.Mock } {
        // Only the two methods the connection uses are mocked.
        return { tools: jest.fn().mockResolvedValue(tools), close: jest.fn().mockResolvedValue(undefined) } as unknown as MCPClient & { close: jest.Mock }
    }

    afterEach(() => {
        jest.clearAllMocks()
    })

    it('should run a consumer tool by name without connecting MCP servers', async () => {
        const toolset = new InvestigationToolset({ investigationTools: [orderTool], toolContext: { region: 'eu' }, mcpServers: [grafana] })

        const output = await toolset.callByName('lookup_order', { orderId: 'o-1' })
        await toolset.close()

        expect(output).toEqual({ orderId: 'o-1', region: 'eu' })
        expect(lookupOrder).toHaveBeenCalledWith({ orderId: 'o-1' }, { region: 'eu' }, { signal: expect.any(AbortSignal) })
        expect(createMCPClient).not.toHaveBeenCalled()
    })

    it('should connect every MCP server once and share the clients between the model and callByName', async () => {
        const grafanaClient = mockClient({ query_logs: queryLogsTool() })
        const lokiClient = mockClient({ loki_query: queryLogsTool() })
        jest.mocked(createMCPClient).mockResolvedValueOnce(grafanaClient).mockResolvedValueOnce(lokiClient)
        const controller = new AbortController()
        const toolset = new InvestigationToolset({ mcpServers: [grafana, loki], signal: controller.signal })

        const modelTools = await toolset.connectToolsForModel(undefined)
        const output = await toolset.callByName('loki__loki_query', { query: 'checkout' })
        await toolset.close()

        expect(Object.keys(modelTools ?? {})).toEqual(['grafana__query_logs', 'loki__loki_query'])
        expect(output).toEqual({ lines: ['log for checkout'] })
        expect(queryLogs).toHaveBeenCalledWith({ query: 'checkout' }, expect.objectContaining({ abortSignal: controller.signal }))
        expect(createMCPClient).toHaveBeenCalledTimes(2)
        expect(grafanaClient.close).toHaveBeenCalledTimes(1)
        expect(lokiClient.close).toHaveBeenCalledTimes(1)
    })

    it('should throw for a tool name no tool has', async () => {
        jest.mocked(createMCPClient).mockResolvedValue(mockClient({ query_logs: queryLogsTool() }))
        const toolset = new InvestigationToolset({ mcpServers: [grafana] })

        await expect(toolset.callByName('grafana__delete_dashboard', {})).rejects.toThrow('There is no investigation tool named "grafana__delete_dashboard"')
        await toolset.close()
    })
})
