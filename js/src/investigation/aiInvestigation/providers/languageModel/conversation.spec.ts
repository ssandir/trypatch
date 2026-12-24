import { createMCPClient, type MCPClient } from '@ai-sdk/mcp'
import { Experimental_StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio'
import { jsonSchema, tool, type ToolSet } from 'ai'
import { createVault, type Vault } from 'flare-redact'
import { z } from 'zod/v4'
import {
    mockLanguageModel,
    mockOutcomeTurn,
    mockToolCallTurn,
    promptText,
    type MockCallOptions,
    type MockGenerateResult,
} from '../../../../test/mockLanguageModel'
import { Logger } from '../../../../logger'
import { defineTool } from '../../tools'
import { buildOutcomeSchema } from '../../outcomeSchema'
import { createLanguageModel } from './createLanguageModel'
import type { InvestigationProviderConfig } from '../types'
import { LanguageModelConversation } from './conversation'
import { InvestigationToolset } from './investigationToolset'
import type { InvestigationToolsetOptions } from './types'

// runAiInvestigation creates one toolset per failed call, so each test conversation gets its own.
type ConversationTestOptions<C> = InvestigationToolsetOptions<C> & { vault?: Vault }

jest.mock('./createLanguageModel')
jest.mock('@ai-sdk/mcp', () => ({ createMCPClient: jest.fn() }))
jest.mock('@ai-sdk/mcp/mcp-stdio', () => ({ Experimental_StdioMCPTransport: jest.fn() }))

describe('LanguageModelConversation', () => {
    const outcomeSchema = buildOutcomeSchema({
        resultSchema: z.object({ status: z.string() }),
    })
    const config = { provider: 'claude', apiKey: 'key' } as const

    async function sendOneTurn<C> (providerConfig: InvestigationProviderConfig, options: ConversationTestOptions<C>): Promise<unknown> {
        return (await sendTurns(providerConfig, 'Investigate', options, ['Something failed']))[0]
    }

    async function sendTurns<C> (
        providerConfig: InvestigationProviderConfig,
        systemPrompt: string,
        options: ConversationTestOptions<C>,
        userPrompts: string[],
    ): Promise<unknown[]> {
        const toolset = new InvestigationToolset(options)
        try {
            const conversation = await LanguageModelConversation.open(providerConfig, systemPrompt, { toolset, vault: options.vault, signal: options.signal })
            const responses: unknown[] = []
            for (const userPrompt of userPrompts) {
                responses.push(await conversation.send(userPrompt, outcomeSchema))
            }
            return responses
        } finally {
            await toolset.close()
        }
    }

    function finalOutcome (status: string): MockGenerateResult {
        return mockOutcomeTurn({ type: 'result', explanation: 'test explanation', result: { status } })
    }

    function useModel (...turns: MockGenerateResult[]): ReturnType<typeof mockLanguageModel> {
        const model = mockLanguageModel(...turns)
        jest.mocked(createLanguageModel).mockReturnValue(model)
        return model
    }

    function toolResultsSentIn (call: MockCallOptions | undefined): unknown[] {
        return (call?.prompt ?? [])
            .filter(message => message.role === 'tool')
            .flatMap(message => message.content)
            .map(part => ('output' in part ? part.output : undefined))
    }

    const lookupOrder = jest.fn((input: { orderId: string }, context?: { region: string }) => ({
        orderId: input.orderId,
        region: context?.region,
        status: 'stuck',
    }))
    const orderTool = defineTool({
        name: 'lookup_order',
        description: 'Look up an order',
        parameters: z.object({ orderId: z.string() }),
        execute: lookupOrder,
    })

    afterEach(() => {
        jest.clearAllMocks()
    })

    it.each([
        ['claude', config, false],
        ['openai-compatible with structured outputs', { provider: 'openai-compatible', baseURL: 'http://llm', model: 'm', supportsStructuredOutputs: true }, false],
        ['openai-compatible without structured outputs', { provider: 'openai-compatible', baseURL: 'http://llm', model: 'm' }, true],
    ] as const)('should put the outcome schema in the prompt only when the provider can\'t enforce it (%s)', async (_label, providerConfig, schemaInPrompt) => {
        const model = useModel(finalOutcome('ok'))

        await sendOneTurn(providerConfig, {})

        expect(promptText(model.doGenerateCalls[0], 'user').includes('Return JSON matching this schema')).toBe(schemaInPrompt)
    })

    it('should return the outcome directly when the model calls no tools', async () => {
        const model = useModel(finalOutcome('rate limited'))

        const result = await sendOneTurn(config, {})

        expect(result).toEqual({ outcome: { type: 'result', explanation: 'test explanation', result: { status: 'rate limited' } } })
        expect(model.doGenerateCalls).toHaveLength(1)
        expect(model.doGenerateCalls[0]?.tools).toBeUndefined()
    })

    it('should send a follow-up turn after the earlier turns, tool rounds included', async () => {
        const model = useModel(
            mockToolCallTurn('lookup_order', { orderId: 'o-1' }),
            finalOutcome('stuck'),
            finalOutcome('still stuck'),
        )

        const responses = await sendTurns(config, 'Investigate', { investigationTools: [orderTool] }, ['Something failed', 'Is it still stuck?'])

        expect(responses).toEqual([
            { outcome: { type: 'result', explanation: 'test explanation', result: { status: 'stuck' } } },
            { outcome: { type: 'result', explanation: 'test explanation', result: { status: 'still stuck' } } },
        ])
        const followUp = model.doGenerateCalls[2]
        expect(followUp?.prompt.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'user'])
        expect(promptText(followUp, 'user')).toContain('Is it still stuck?')
        expect(followUp?.tools?.map(sentTool => sentTool.name)).toEqual(['lookup_order'])
    })

    it('should redact the system prompt and every turn, and restore every response', async () => {
        const vault = createVault({ terms: ['secret-order'] })
        const placeholder = String(vault.redact('secret-order'))
        const model = useModel(finalOutcome(placeholder), finalOutcome(placeholder))

        const responses = await sendTurns(config, 'Orders look like secret-order', { vault }, ['secret-order failed', 'Is secret-order still stuck?'])

        expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).not.toContain('secret-order')
        expect(responses).toEqual([
            { outcome: { type: 'result', explanation: 'test explanation', result: { status: 'secret-order' } } },
            { outcome: { type: 'result', explanation: 'test explanation', result: { status: 'secret-order' } } },
        ])
    })

    it('should run investigation tools with the tool context and feed results into the next turn', async () => {
        const model = useModel(
            mockToolCallTurn('lookup_order', { orderId: 'o-1' }),
            finalOutcome('order o-1 is stuck'),
        )

        const result = await sendOneTurn(config, {
            investigationTools: [orderTool],
            toolContext: { region: 'eu' },
        })

        expect(result).toEqual({ outcome: { type: 'result', explanation: 'test explanation', result: { status: 'order o-1 is stuck' } } })
        expect(lookupOrder).toHaveBeenCalledWith({ orderId: 'o-1' }, { region: 'eu' }, { signal: expect.any(AbortSignal) })
        expect(model.doGenerateCalls).toHaveLength(2)
        expect(toolResultsSentIn(model.doGenerateCalls[1])).toEqual([
            { type: 'json', value: { orderId: 'o-1', region: 'eu', status: 'stuck' } },
        ])
    })

    it('should send tool failures back to the model instead of failing the investigation', async () => {
        const failingTool = defineTool({
            name: 'flaky',
            description: 'Always fails',
            execute: () => {
                throw new Error('db unavailable')
            },
        })
        const model = useModel(mockToolCallTurn('flaky', {}), finalOutcome('database outage'))

        const result = await sendOneTurn(config, {
            investigationTools: [failingTool],
        })

        expect(result).toEqual({ outcome: { type: 'result', explanation: 'test explanation', result: { status: 'database outage' } } })
        expect(JSON.stringify(toolResultsSentIn(model.doGenerateCalls[1]))).toContain('db unavailable')
    })

    it('should stop after maxToolIterations tool rounds', async () => {
        const model = useModel(
            mockToolCallTurn('lookup_order', { orderId: 'o-1' }, 'call-1'),
            mockToolCallTurn('lookup_order', { orderId: 'o-2' }, 'call-2'),
            mockToolCallTurn('lookup_order', { orderId: 'o-3' }, 'call-3'),
        )

        await expect(sendOneTurn({ ...config, maxToolIterations: 1 }, {
            investigationTools: [orderTool],
        })).rejects.toThrow('Investigation did not reach an outcome within 1 tool iterations')
        expect(model.doGenerateCalls).toHaveLength(2)
    })

    it('should restore redacted tool input and redact tool output', async () => {
        const vault = createVault({ terms: ['secret-order'] })
        const placeholder = String(vault.redact('secret-order'))
        const model = useModel(
            mockToolCallTurn('lookup_order', { orderId: placeholder }),
            finalOutcome('stuck'),
        )

        await sendOneTurn(config, {
            investigationTools: [orderTool],
            vault,
        })

        expect(placeholder).not.toBe('secret-order')
        expect(lookupOrder).toHaveBeenCalledWith({ orderId: 'secret-order' }, undefined, { signal: expect.any(AbortSignal) })
        expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).not.toContain('secret-order')
    })

    it('should hand investigation tools a signal that fires when the caller aborts', async () => {
        const controller = new AbortController()
        let toolSignal: AbortSignal | undefined
        const signalTool = defineTool({
            name: 'signal_tool',
            description: 'Captures its signal',
            execute: (_input, _context, { signal }) => {
                toolSignal = signal
                return 'done'
            },
        })
        useModel(mockToolCallTurn('signal_tool', {}), finalOutcome('done'))

        await sendOneTurn(config, {
            investigationTools: [signalTool],
            signal: controller.signal,
        })
        controller.abort()

        expect(toolSignal?.aborted).toBe(true)
    })

    describe('mcpServers', () => {
        const warn = jest.fn()
        const logger = new Logger({ logger: { ...console, warn } })
        const queryLogs = jest.fn((input: { query: string }) => ({ lines: [`log for ${input.query}`] }))

        function mcpTools (): ToolSet {
            return {
                query_logs: tool({
                    description: 'Query logs',
                    inputSchema: jsonSchema<{ query: string }>({
                        type: 'object',
                        properties: { query: { type: 'string' } },
                        required: ['query'],
                    }),
                    execute: queryLogs,
                }),
                delete_dashboard: tool({
                    description: 'Delete a dashboard',
                    inputSchema: jsonSchema({ type: 'object', properties: {} }),
                    execute: () => ({ deleted: true }),
                }),
            }
        }

        function mockClient (tools: ToolSet = mcpTools()): MCPClient & { close: jest.Mock } {
            return { tools: jest.fn().mockResolvedValue(tools), close: jest.fn().mockResolvedValue(undefined) } as unknown as MCPClient & { close: jest.Mock }
        }

        const grafana = { name: 'grafana', type: 'http', url: 'https://mcp.internal/grafana' } as const

        it('should expose prefixed MCP tools filtered by allowedTools and close the client', async () => {
            const client = mockClient()
            jest.mocked(createMCPClient).mockResolvedValue(client)
            const model = useModel(
                mockToolCallTurn('grafana__query_logs', { query: 'checkout' }),
                finalOutcome('checkout timed out'),
            )

            const result = await sendOneTurn(config, {
                investigationTools: [orderTool],
                mcpServers: [{ ...grafana, headers: { Authorization: 'Bearer t' }, allowedTools: ['query_logs'] }],
                logger,
            })

            expect(result).toEqual({ outcome: { type: 'result', explanation: 'test explanation', result: { status: 'checkout timed out' } } })
            expect(model.doGenerateCalls[0]?.tools?.map(sentTool => sentTool.name)).toEqual(['lookup_order', 'grafana__query_logs'])
            expect(queryLogs).toHaveBeenCalledWith({ query: 'checkout' }, expect.anything())
            expect(jest.mocked(createMCPClient)).toHaveBeenCalledWith(expect.objectContaining({
                transport: expect.objectContaining({ type: 'http', url: grafana.url, headers: { Authorization: 'Bearer t' } }),
            }))
            expect(client.close).toHaveBeenCalledTimes(1)
            expect(warn).not.toHaveBeenCalled()
        })

        it('should keep clients connected across turns and close them once', async () => {
            const client = mockClient()
            jest.mocked(createMCPClient).mockResolvedValue(client)
            const model = useModel(finalOutcome('a'), finalOutcome('b'))

            await sendTurns(config, 'Investigate', { mcpServers: [grafana] }, ['Something failed', 'And now?'])

            expect(createMCPClient).toHaveBeenCalledTimes(1)
            expect(model.doGenerateCalls[1]?.tools?.map(sentTool => sentTool.name)).toContain('grafana__query_logs')
            expect(client.close).toHaveBeenCalledTimes(1)
        })

        it('should warn about allowed tools the server does not expose', async () => {
            jest.mocked(createMCPClient).mockResolvedValue(mockClient())
            useModel(finalOutcome('unknown'))

            await sendOneTurn(config, {
                mcpServers: [{ ...grafana, allowedTools: ['query_logs', 'query_metrics', 'get_alerts'] }],
                logger,
            })

            expect(warn).toHaveBeenCalledWith('[ssandir/trypatch] MCP server "grafana" does not expose allowed tools "query_metrics", "get_alerts"')
        })

        it('should start stdio servers through the stdio transport', async () => {
            jest.mocked(createMCPClient).mockResolvedValue(mockClient())
            useModel(finalOutcome('unknown'))

            await sendOneTurn(config, {
                mcpServers: [{ name: 'db', type: 'stdio', command: 'npx', args: ['db-mcp'], env: { DB_URL: 'x' } }],
            })

            expect(Experimental_StdioMCPTransport).toHaveBeenCalledWith({ command: 'npx', args: ['db-mcp'], env: { DB_URL: 'x' } })
        })

        it('should resolve header functions once per investigation', async () => {
            jest.mocked(createMCPClient).mockImplementation(() => Promise.resolve(mockClient()))
            const headers = jest.fn(() => Promise.resolve({ Authorization: 'Bearer fresh' }))
            useModel(finalOutcome('a'), finalOutcome('b'))

            for (let i = 0; i < 2; i++) {
                await sendOneTurn(config, {
                    mcpServers: [{ ...grafana, headers }],
                })
            }

            expect(headers).toHaveBeenCalledTimes(2)
        })

        it('should skip a server whose header function throws, without connecting it', async () => {
            const model = useModel(finalOutcome('no logs'))

            await sendOneTurn(config, {
                mcpServers: [{ ...grafana, headers: () => Promise.reject(new Error('vault sealed')) }],
                logger,
            })

            expect(createMCPClient).not.toHaveBeenCalled()
            expect(warn).toHaveBeenCalledWith('[ssandir/trypatch] MCP server "grafana" is unavailable and was skipped', expect.any(Error))
            expect(model.doGenerateCalls[0]?.tools).toBeUndefined()
        })

        it('should skip an unreachable server with a warning, keeping other servers', async () => {
            const loki = mockClient({ loki_query: mcpTools()['query_logs']! })
            jest.mocked(createMCPClient)
                .mockRejectedValueOnce(new Error('connect ECONNREFUSED mcp.internal'))
                .mockResolvedValueOnce(loki)
            const model = useModel(finalOutcome('probably a timeout'))

            const result = await sendOneTurn(config, {
                mcpServers: [grafana, { name: 'loki', type: 'http', url: 'https://loki.example.com/mcp' }],
                logger,
            })

            expect(result).toEqual({ outcome: { type: 'result', explanation: 'test explanation', result: { status: 'probably a timeout' } } })
            expect(warn).toHaveBeenCalledWith('[ssandir/trypatch] MCP server "grafana" is unavailable and was skipped', expect.any(Error))
            expect(model.doGenerateCalls[0]?.tools?.map(sentTool => sentTool.name)).toEqual(['loki__loki_query'])
            expect(loki.close).toHaveBeenCalledTimes(1)
        })

        it('should still investigate when every server is unavailable', async () => {
            jest.mocked(createMCPClient).mockRejectedValue(new Error('down'))
            const model = useModel(finalOutcome('rate limited'))

            const result = await sendOneTurn(config, {
                mcpServers: [grafana],
                logger,
            })

            expect(result).toEqual({ outcome: { type: 'result', explanation: 'test explanation', result: { status: 'rate limited' } } })
            expect(model.doGenerateCalls[0]?.tools).toBeUndefined()
        })

        it('should restore redacted MCP tool input and redact its output', async () => {
            jest.mocked(createMCPClient).mockResolvedValue(mockClient())
            const vault = createVault({ terms: ['secret-order'] })
            const placeholder = String(vault.redact('secret-order'))
            queryLogs.mockReturnValueOnce({ lines: ['secret-order failed'] })
            const model = useModel(
                mockToolCallTurn('grafana__query_logs', { query: placeholder }),
                finalOutcome('stuck'),
            )

            await sendOneTurn(config, {
                mcpServers: [grafana],
                vault,
            })

            expect(queryLogs).toHaveBeenCalledWith({ query: 'secret-order' }, expect.anything())
            expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).not.toContain('secret-order')
        })

        it('should warn about a failing close without changing the outcome', async () => {
            const client = mockClient()
            client.close.mockRejectedValue(new Error('already closed'))
            jest.mocked(createMCPClient).mockResolvedValue(client)
            useModel(finalOutcome('rate limited'))

            const result = await sendOneTurn(config, {
                mcpServers: [grafana],
                logger,
            })

            expect(result).toEqual({ outcome: { type: 'result', explanation: 'test explanation', result: { status: 'rate limited' } } })
            expect(warn).toHaveBeenCalledWith('[ssandir/trypatch] Failed to close MCP client for server "grafana"', expect.any(Error))
        })

        it('should reject MCP tools that collide with an investigation tool', async () => {
            const client = mockClient({ lookup: mcpTools()['query_logs']! })
            jest.mocked(createMCPClient).mockResolvedValue(client)
            useModel(finalOutcome('x'))

            await expect(sendOneTurn(config, {
                investigationTools: [defineTool({ name: 'grafana__lookup', description: 'x', execute: () => null })],
                mcpServers: [grafana],
            })).rejects.toThrow('MCP tool "grafana__lookup" has the same name as an investigation tool')
            expect(client.close).toHaveBeenCalledTimes(1)
        })
    })
})
