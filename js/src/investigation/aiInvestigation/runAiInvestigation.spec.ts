import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod/v4'
import { createCoreFunction } from '../../core/createCoreFunction'
import { TrypatchConfigError, TrypatchLimitedError } from '../../errors'
import { Logger } from '../../logger'
import { THROW_LOCATION, writeCompiledFileWithSourceMap } from '../../test/compiledFileWithSourceMap'
import { requestBody } from '../../test/fetch'
import { mockCallTiming } from '../../test/mockCallTiming'
import { mockMethodDescriptor } from '../../test/mockMethodDecoratorContext'
import { scriptedMcpServer } from '../../test/scriptedMcpServer'
import { scriptedProvider } from '../../test/scriptedProvider'
import type { AiInvestigationOptions, InvestigationContext } from '../../types'
import { buildInvestigationContext } from '../investigationContext'
import { InvestigationLimiter, type InvestigationLimiterLike } from './limiter'
import { InProcessMemoryStore } from './memory/memoryStore'
import { runAiInvestigation } from './runAiInvestigation'
import { defineTool } from './tools'

jest.mock('node:timers/promises', () => ({ setTimeout: jest.fn(() => Promise.resolve()) }))

const ANSWER = { outcome: { type: 'result', explanation: 'the service renamed price', result: 5 } }

describe('runAiInvestigation', () => {
    const { config } = scriptedProvider('claude', Array.from({ length: 10 }, () => ({ answer: ANSWER })))
    const fetchAnswer = jest.fn(config.fetch)
    const ctx = buildInvestigationContext(new Error('boom'), mockMethodDescriptor('getPrice'), new (class Billing {})(), ['order-1'], mockCallTiming())

    beforeEach(() => {
        jest.clearAllMocks()
    })

    async function investigate (
        { fetch = fetchAnswer, ...options }: Partial<AiInvestigationOptions> & { fetch?: typeof globalThis.fetch } = {},
        { failedCall = ctx, signal }: { failedCall?: InvestigationContext, signal?: AbortSignal } = {},
    ): Promise<unknown> {
        const allOptions: AiInvestigationOptions = { resultSchema: z.number(), investigationProvider: { ...config, fetch }, ...options }
        return await runAiInvestigation(failedCall, allOptions, createCoreFunction(allOptions), new InProcessMemoryStore(), undefined, signal)
    }

    describe('prompt', () => {
        function sentPrompt (): string {
            const { messages } = requestBody(fetchAnswer) as { messages: unknown }
            return JSON.stringify(messages)
        }

        it('should describe the failed call with the sanitized arguments', async () => {
            const failedCall = { ...ctx, deployContext: { repository: 'https://github.com/acme/api', commit: 'abc123' } }

            await investigate({ investigationBehavior: { sanitizeArgs: () => ['hidden-order'], allowMethodSource: true } }, { failedCall })

            const prompt = sentPrompt()
            expect(prompt).toContain('TypeScript method: Billing.getPrice')
            expect(prompt).toContain('Repository: https://github.com/acme/api')
            expect(prompt).toContain('Deployed commit: abc123')
            expect(prompt).toContain('it may be compiled or minified')
            expect(prompt).toContain(ctx.methodSource)
            expect(prompt).toContain('hidden-order')
            expect(prompt).not.toContain('order-1')
        })

        it('should be the consumer\'s own one when set, which gets the sanitized arguments', async () => {
            await investigate({ investigationBehavior: { sanitizeArgs: () => ['hidden-order'], prompt: ({ args }) => `Fix ${String(args[0])}` } })

            expect(sentPrompt()).toContain('Fix hidden-order')
            expect(sentPrompt()).not.toContain('Billing.getPrice')
        })

        it('should show and explain source map locations', async () => {
            const appDirectory = await mkdtemp(path.join(tmpdir(), 'trypatch-core-prompt-'))
            try {
                const compiledFile = path.join(appDirectory, 'client.js')
                await writeCompiledFileWithSourceMap(compiledFile, { mapSource: '../src/client.ts', sourceMap: 'file' })
                const error = Object.assign(new Error('boom'), { stack: `Error: boom\n    at getProduct (${compiledFile}:${THROW_LOCATION.compiled})` })

                await investigate({}, { failedCall: { ...ctx, error } })
            } finally {
                await rm(appDirectory, { recursive: true, force: true })
            }

            expect(sentPrompt()).toContain(`[source map: ../src/client.ts:${THROW_LOCATION.original}]`)
            expect(sentPrompt()).toContain('Find the file in the repository by the end of its path.')
        })
    })

    describe('limiter', () => {
        it('should be held for the provider\'s answer, but not while the result tool runs', async () => {
            const limiter = new InvestigationLimiter({ maxConcurrent: 1, waitForFreeSlot: false })
            const isSlotFree = (): Promise<boolean> => limiter.run(() => Promise.resolve(true)).catch(() => false)
            const wasSlotFree: Record<string, boolean> = {}
            const { config: { fetch: fetchToolChoice } } = scriptedProvider('claude', [{ answer: { outcome: { type: 'resultTool', explanation: 'x', toolName: 'list_price', input: {} } } }])

            await expect(investigate({
                limiter,
                fetch: async (...args) => {
                    wasSlotFree['duringRequest'] = await isSlotFree()
                    return await fetchToolChoice!(...args)
                },
                resultTools: [defineTool({
                    name: 'list_price',
                    description: 'Returns the list price.',
                    execute: async () => {
                        wasSlotFree['duringResultTool'] = await isSlotFree()
                        return 7
                    },
                })],
            })).resolves.toBe(7)

            expect(wasSlotFree).toEqual({ duringRequest: false, duringResultTool: true })
        })

        it('should get its slot back when the investigation fails', async () => {
            const limiter = new InvestigationLimiter({ maxConcurrent: 1, waitForFreeSlot: false })

            await expect(investigate({ limiter, fetch: () => Promise.resolve(new Response('denied', { status: 401 })) })).rejects.toThrow('denied')

            await expect(investigate({ limiter })).resolves.toBe(5)
        })

        it('should end the investigation without a request when it gives no slot', async () => {
            const limitedError = new TrypatchLimitedError()

            await expect(investigate({ limiter: { run: () => Promise.reject(limitedError) } })).rejects.toBe(limitedError)
            // Breaks the limiter's contract, and the call would otherwise wait forever.
            const limiterWithoutRun = { run: () => Promise.resolve() } as unknown as InvestigationLimiterLike
            await expect(investigate({ limiter: limiterWithoutRun })).rejects.toThrow('The limiter neither ran the investigation nor said why')

            expect(fetchAnswer).not.toHaveBeenCalled()
        })
    })

    describe('tools', () => {
        const LOGS = { name: 'logs', type: 'http', url: 'https://mcp.internal/logs' } as const

        it('should let the AI call MCP tools, and close the connection when the investigation ends', async () => {
            const queryLogs = jest.fn(() => ({ content: [{ type: 'text', text: 'price was renamed' }] }))
            const logs = scriptedMcpServer([{ name: 'query', call: queryLogs }, { name: 'delete' }])
            const { config: { fetch }, requestBodies } = scriptedProvider('claude', [
                { toolCalls: [{ name: 'logs__query', input: { service: 'billing' } }] },
                { answer: ANSWER },
            ])

            await expect(investigate({ fetch: fetch!, mcpServers: [{ ...LOGS, allowedTools: ['query'], fetch: logs.fetch }] })).resolves.toBe(5)

            expect(queryLogs).toHaveBeenCalledWith({ service: 'billing' })
            expect(requestBodies[0]).not.toContain('logs__delete')
            expect(requestBodies[1]).toContain('price was renamed')
            expect(logs.requests.at(-1)?.method).toBe('DELETE')
        })

        it('should close the MCP connections when the investigation fails', async () => {
            const logs = scriptedMcpServer([{ name: 'query' }])

            await expect(investigate({
                fetch: () => Promise.resolve(new Response('denied', { status: 401 })),
                mcpServers: [{ ...LOGS, fetch: logs.fetch }],
            })).rejects.toThrow('denied')

            expect(logs.requests.at(-1)?.method).toBe('DELETE')
        })

        it('should give read_call_context the sanitized arguments', async () => {
            const { config: { fetch }, requestBodies } = scriptedProvider('claude', [
                { toolCalls: [{ name: 'trypatch_builtin_read_call_context', input: { root: 'args', path: [] } }] },
                { answer: ANSWER },
            ])

            await investigate({ fetch: fetch!, investigationBehavior: { prompt: 'Fix it.', sanitizeArgs: () => ['hidden-order'] } })

            expect(requestBodies[1]).toContain('hidden-order')
            expect(requestBodies[1]).not.toContain('order-1')
        })
    })

    describe('memory', () => {
        it('should give expressions real dates, and keep what it learned in the store it gets', async () => {
            const memory = {
                matcher: 'error.retryAt > timing.startedAt && args[0] == "order-1"',
                builder: { steps: [], outcomeExpression: '{"type": "result", "result": 5}' },
            }
            const { config: investigationProvider, requestBodies } = scriptedProvider('claude', [{ answer: { ...ANSWER, memory } }])
            const options: AiInvestigationOptions = { resultSchema: z.number(), investigationProvider, memory: { confirmationsRequired: 1 } }
            const coreFunction = createCoreFunction(options)
            const memoryStore = new InProcessMemoryStore()
            const failedCall = { ...ctx, error: Object.assign(new Error('429'), { retryAt: new Date(ctx.timing.startedAt.getTime() + 1) }) }

            await expect(runAiInvestigation(failedCall, options, coreFunction, memoryStore)).resolves.toBe(5)
            await expect(runAiInvestigation(failedCall, options, coreFunction, memoryStore)).resolves.toBe(5)

            expect(requestBodies).toHaveLength(1)
        })

        it.each(['get', 'set'] as const)('should fail the investigation with the store\'s error when its %s fails', async (failingFunction) => {
            const store = new InProcessMemoryStore()
            jest.spyOn(store, failingFunction).mockRejectedValue(new Error('connection lost'))
            const answer = { ...ANSWER, memory: { matcher: 'true', builder: { steps: [], outcomeExpression: '{"type": "result", "result": 5}' } } }
            const { config: investigationProvider } = scriptedProvider('claude', [{ answer }])
            const options: AiInvestigationOptions = { resultSchema: z.number(), investigationProvider, memory: {} }

            await expect(runAiInvestigation(ctx, options, createCoreFunction(options), store)).rejects.toThrow('connection lost')
        })
    })

    describe('aborted signal', () => {
        const reason = new Error('cancelled')

        it('should reach the limiter, and stop a request the limiter allows too late', async () => {
            const controller = new AbortController()
            const run = jest.fn(async (task: () => Promise<unknown>) => {
                controller.abort(reason)
                return await task()
            })

            await expect(investigate({ limiter: { run } as InvestigationLimiterLike }, { signal: controller.signal })).rejects.toBe(reason)

            expect(run).toHaveBeenCalledWith(expect.any(Function), controller.signal)
            expect(fetchAnswer).not.toHaveBeenCalled()
        })

        it('should end a running request instead of sending it again', async () => {
            const controller = new AbortController()
            const fetchUntilAborted = jest.fn((_url: unknown, init?: RequestInit) => new Promise<never>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => {
                    reject(new Error('aborted'))
                })
                controller.abort(reason)
            }))

            await expect(investigate({ fetch: fetchUntilAborted }, { signal: controller.signal })).rejects.toBe(reason)

            expect(fetchUntilAborted).toHaveBeenCalledTimes(1)
        })
    })

    it('should wait and try again when the provider can\'t be reached, then say why', async () => {
        const unreachable = jest.fn(() => Promise.reject(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') })))

        await expect(investigate({ fetch: unreachable })).rejects.toThrow('fetch failed: connect ECONNREFUSED')

        expect(unreachable).toHaveBeenCalledTimes(3)
        expect(jest.mocked(sleep).mock.calls.map(([milliseconds]) => milliseconds)).toEqual([2_000, 4_000])
    })

    describe('outcome', () => {
        it('should be logged with its explanation and passed to onAiInvestigationEnd', async () => {
            const info = jest.fn()
            const onAiInvestigationEnd = jest.fn()
            const options: AiInvestigationOptions = { resultSchema: z.number(), investigationProvider: { ...config, fetch: fetchAnswer }, onAiInvestigationEnd }
            const logger = new Logger({ logger: { ...console, info }, verbosity: 'high' })

            await runAiInvestigation(ctx, options, createCoreFunction(options), new InProcessMemoryStore(), logger)

            expect(info).toHaveBeenCalledWith('[ssandir/trypatch] Investigation of Billing.getPrice ended with outcome result from investigation', 'the service renamed price')
            expect(onAiInvestigationEnd).toHaveBeenCalledWith(ctx, { type: 'result', result: 5, explanation: 'the service renamed price', source: 'investigation' })
        })

        it('should be discarded when onAiInvestigationEnd throws', async () => {
            const callbackError = new Error('value rejected')

            await expect(investigate({ onAiInvestigationEnd: () => Promise.reject(callbackError) })).rejects.toBe(callbackError)
        })

        it('should not reach onAiInvestigationEnd once the call aborted', async () => {
            const controller = new AbortController()
            const reason = new Error('cancelled')
            const onAiInvestigationEnd = jest.fn()
            const { config: { fetch } } = scriptedProvider('claude', [{ answer: { outcome: { type: 'resultTool', explanation: 'x', toolName: 'submit', input: {} } } }])
            const submit = defineTool({
                name: 'submit',
                description: 'Submits.',
                execute: () => {
                    controller.abort(reason)
                    return 7
                },
            })

            await expect(investigate({ fetch: fetch!, resultTools: [submit], onAiInvestigationEnd }, { signal: controller.signal })).rejects.toBe(reason)

            expect(onAiInvestigationEnd).not.toHaveBeenCalled()
        })

        it('should fit a Zod schema with string formats', async () => {
            const order = { email: 'buyer@example.com', id: '123e4567-e89b-12d3-a456-426614174000', placedAt: '2026-10-09T08:15:00Z' }
            const { config: { fetch } } = scriptedProvider('claude', [{ answer: { outcome: { ...ANSWER.outcome, result: order } } }])

            await expect(investigate({
                fetch: fetch!,
                resultSchema: z.object({ email: z.email(), id: z.uuid(), placedAt: z.iso.datetime() }),
            })).resolves.toEqual(order)
        })
    })

    it('should send secrets only when redactConfig is false', async () => {
        const failedCall = { ...ctx, error: new Error('no price for jane@example.com') }

        await investigate({}, { failedCall })
        await investigate({ redactConfig: false }, { failedCall })

        expect(JSON.stringify(requestBody(fetchAnswer, 0))).not.toContain('jane@example.com')
        expect(JSON.stringify(requestBody(fetchAnswer, 1))).toContain('jane@example.com')
    })

    it('should parse a JSON-encoded result when there is no resultSchema', async () => {
        const { config: investigationProvider } = scriptedProvider('claude', [{ answer: { outcome: { ...ANSWER.outcome, result: '{"inStock":true}' } } }])
        const options = { investigationProvider }

        await expect(runAiInvestigation(ctx, options, createCoreFunction(options), new InProcessMemoryStore())).resolves.toEqual({ inStock: true })
    })

    it('should reject options no investigation could work with', () => {
        expect(() => createCoreFunction({ investigationProvider: config, redactConfig: { disable: ['emial'] } }))
            .toThrow(new TrypatchConfigError('There is no redaction detector or tag named emial'))
    })
})
