import { Logger } from '../logger'
import { defineTool } from '../investigation/aiInvestigation/tools'
import { scriptedMcpServer } from '../test/scriptedMcpServer'
import { mockCallTiming } from '../test/mockCallTiming'
import { mockMethodDescriptor } from '../test/mockMethodDecoratorContext'
import { buildInvestigationContext } from '../investigation/investigationContext'
import type { AiInvestigationOptions } from '../types'
import { ToolRunner } from './toolRunner'

describe('ToolRunner', () => {
    const warn = jest.fn()
    const logger = new Logger({ logger: { ...console, warn } })
    const ctx = buildInvestigationContext(new Error('boom', { cause: new Error('socket closed') }), mockMethodDescriptor(), undefined, ['hidden-order'], mockCallTiming())

    function createToolRunner (options: Partial<AiInvestigationOptions>, signal?: AbortSignal): ToolRunner<unknown> {
        return new ToolRunner(ctx, { investigationProvider: { provider: 'openai', apiKey: 'test-key' }, ...options }, logger, signal)
    }

    beforeEach(() => {
        jest.clearAllMocks()
    })

    it('should run the consumer\'s tools with the tool context and a signal that fires when the call aborts', async () => {
        const controller = new AbortController()
        const execute = jest.fn((_input: unknown, _context: unknown, _options: { signal: AbortSignal }) => 'found')
        const toolRunner = createToolRunner({
            investigationTools: [defineTool({ name: 'look_up', description: 'Looks up.', parameters: { type: 'object' }, execute })],
            toolContext: { region: 'eu' },
        }, controller.signal)

        await expect(toolRunner.runAll([{ name: 'look_up', input: { id: 1 } }])).resolves.toEqual([{ output: 'found' }])
        controller.abort()

        expect(execute).toHaveBeenCalledWith({ id: 1 }, { region: 'eu' }, expect.anything())
        expect(execute.mock.calls[0]![2].signal.aborted).toBe(true)
    })

    it('should let the AI read the failed call it was given', async () => {
        const name = 'trypatch_builtin_read_call_context'

        await expect(createToolRunner({}).runAll([
            { name, input: { root: 'error', path: ['cause', 'message'] } },
            { name, input: { root: 'args', path: [0] } },
            { name, input: { root: 'args', path: [5] } },
        ])).resolves.toEqual([
            { output: 'socket closed' },
            { output: 'hidden-order' },
            { error: 'Error: Cannot read [5] of args: it has 1 items' },
        ])
    })

    describe('with MCP servers', () => {
        const LOGS = { name: 'logs', type: 'http', url: 'https://mcp.internal/logs' } as const

        it('should list the tools of every page and call them on their server', async () => {
            const logs = scriptedMcpServer([
                { name: 'query', description: 'Queries logs.', call: input => ({ content: [{ type: 'text', text: 'checkout failed' }], structuredContent: { input } }) },
                { name: 'tail', call: () => ({ content: [{ type: 'text', text: 'no such stream' }, { type: 'text', text: 'try query' }], isError: true }) },
            ])
            const toolRunner = createToolRunner({ mcpServers: [{ ...LOGS, fetch: logs.fetch }] })

            await expect(toolRunner.connectMcpServers()).resolves.toEqual({
                logs: [
                    { name: 'query', description: 'Queries logs.', inputSchema: { type: 'object' } },
                    { name: 'tail', description: undefined, inputSchema: { type: 'object' } },
                ],
            })
            await expect(toolRunner.runAll([
                { mcpServer: 'logs', name: 'query', input: { service: 'checkout' } },
                { mcpServer: 'logs', name: 'tail', input: {} },
            ])).resolves.toEqual([
                { output: { content: [{ type: 'text', text: 'checkout failed' }], structuredContent: { input: { service: 'checkout' } } } },
                { error: 'Error: no such stream\ntry query' },
            ])
            await toolRunner.close()

            expect(warn).not.toHaveBeenCalled()
            // Ends the session on the server.
            expect(logs.requests.at(-1)?.method).toBe('DELETE')
        })

        it('should skip a server it can\'t reach with a warning, and keep the others', async () => {
            const logs = scriptedMcpServer([{ name: 'query' }])
            const toolRunner = createToolRunner({
                mcpServers: [
                    { name: 'down', type: 'http', url: 'https://mcp.internal/down', fetch: () => Promise.reject(new Error('connect ECONNREFUSED')) },
                    { name: 'sealed', type: 'http', url: 'https://mcp.internal/sealed', headers: () => Promise.reject(new Error('vault sealed')) },
                    { ...LOGS, headers: () => Promise.resolve({ Authorization: 'Bearer fresh' }), fetch: logs.fetch },
                ],
            })

            await expect(toolRunner.connectMcpServers()).resolves.toEqual({ logs: [expect.objectContaining({ name: 'query' })] })
            await toolRunner.close()

            expect(warn.mock.calls.map(([message]) => message as unknown)).toEqual(expect.arrayContaining([
                '[ssandir/trypatch] MCP server "down" is unavailable and was skipped',
                '[ssandir/trypatch] MCP server "sealed" is unavailable and was skipped',
            ]))
            expect(logs.requests.every(({ headers }) => headers.get('authorization') === 'Bearer fresh')).toBe(true)
        })

        it('should stop waiting for a server\'s headers once the call aborts', async () => {
            const controller = new AbortController()
            const toolRunner = createToolRunner({
                mcpServers: [{
                    ...LOGS,
                    headers: () => new Promise<never>(() => {}),
                }],
            }, controller.signal)

            const toolsByServer = toolRunner.connectMcpServers()
            controller.abort(new Error('cancelled'))

            await expect(toolsByServer).resolves.toEqual({})
        })
    })
})
