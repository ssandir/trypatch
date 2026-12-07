import { z } from 'zod/v4'
import { Logger } from '../../../logger'
import { mockCallTiming } from '../../../test/mockCallTiming'
import { mockLanguageModel, mockToolCallTurn, mockTurn, promptText, type MockGenerateResult } from '../../../test/mockLanguageModel'
import { mockMethodDescriptor } from '../../../test/mockMethodDecoratorContext'
import type { AiInvestigationOptions, ResolvedOutcome } from '../../../types'
import { buildInvestigationContext } from '../../investigationContext'
import { createLanguageModel } from '../providers/languageModel/createLanguageModel'
import { runAiInvestigation } from '../runAiInvestigation'
import { defineTool } from '../tools'
import type { InvestigationLimiterLike } from '../limiter'
import { TEST_CEL_EXPRESSION_TOOL_NAME } from '../tools/builtin'
import { MATCH_RECORD_INTERVAL_MS } from './entries/memoryEntries'
import { InvestigationMemory } from './investigationMemory'
import type { LearnedExpressions } from './memorySchema'
import type { InvestigationMemoryOptions } from './types'
import { builderWithoutSteps } from '../../../test/memoryBuilder'

jest.mock('../providers/languageModel/createLanguageModel')

class HttpError extends Error {
    constructor (readonly status: number) {
        super(`Request failed with status ${status}`)
    }
}

describe('InvestigationMemory', () => {
    const priceSchema = z.object({ price: z.number() })
    const priceBuilder = builderWithoutSteps('{"type": "result", "result": {"price": args[0].qty * 2.0}}')
    const rateLimitMemory = { matcher: 'error.status == 429', builder: priceBuilder }
    const warn = jest.fn()
    const onAiInvestigationEnd = jest.fn<undefined, [unknown, ResolvedOutcome]>()

    function textTurn (response: unknown): MockGenerateResult {
        return mockTurn([{ type: 'text', text: JSON.stringify(response) }])
    }

    function learningTurn (price: number, memory: LearnedExpressions | null): MockGenerateResult {
        return textTurn({ outcome: { type: 'result', explanation: 'Rate limited, so the list price applies', result: { price } }, memory })
    }

    function useTurns (...turns: MockGenerateResult[]): ReturnType<typeof mockLanguageModel> {
        const model = mockLanguageModel(...turns)
        jest.mocked(createLanguageModel).mockReturnValue(model)
        return model
    }

    function createMemory (confirmationsRequired: number, options: InvestigationMemoryOptions = {}): InvestigationMemory {
        return new InvestigationMemory({ confirmationsRequired, ...options }, new Logger({ logger: { ...console, warn } }))
    }

    async function callFailingWith (
        memory: InvestigationMemory,
        status: number,
        args: unknown[],
        extraOptions: Pick<AiInvestigationOptions<typeof priceSchema, unknown>, 'resultTools' | 'customErrors' | 'limiter' | 'investigationTools'> = {},
        signal?: AbortSignal,
    ): Promise<unknown> {
        const ctx = buildInvestigationContext(new HttpError(status), mockMethodDescriptor('getQuote'), undefined, args, mockCallTiming())
        return await runAiInvestigation(ctx, {
            investigationProvider: { provider: 'openai', apiKey: 'test-key' },
            resultSchema: priceSchema,
            onAiInvestigationEnd,
            ...extraOptions,
        }, undefined, signal, memory)
    }

    function fetchPriceLearningTurn (): MockGenerateResult {
        return textTurn({
            outcome: { type: 'resultTool', explanation: 'The page moved, so fetch the new one', toolName: 'fetch_price', input: {} },
            memory: { matcher: 'error.status == 429', builder: builderWithoutSteps('{"type": "resultTool", "toolName": "fetch_price", "input": {}}') },
        })
    }

    // Each call runs the next handler, so a test decides which uses of the remembered fix fail.
    function fetchPriceTool (...handlers: (() => { price: number })[]): ReturnType<typeof defineTool<undefined, unknown, { price: number }>> {
        let calls = 0
        return defineTool({
            name: 'fetch_price',
            description: 'Fetch the price from the new page',
            execute: () => {
                const handler = handlers[Math.min(calls, handlers.length - 1)]
                calls++
                if (!handler) {
                    throw new Error('fetchPriceTool needs a handler')
                }
                return handler()
            },
        })
    }

    function throwLayoutChanged (): never {
        throw new Error('layout changed')
    }

    function sources (): string[] {
        return onAiInvestigationEnd.mock.calls.map(([, outcome]) => outcome.source)
    }

    afterEach(() => {
        jest.useRealTimers()
        jest.clearAllMocks()
    })

    it('should learn on a miss and reuse a trusted outcome without a provider call', async () => {
        const model = useTurns(learningTurn(6, rateLimitMemory))
        const memory = createMemory(1)

        await expect(callFailingWith(memory, 429, [{ qty: 3 }])).resolves.toEqual({ price: 6 })
        await expect(callFailingWith(memory, 429, [{ qty: 5 }])).resolves.toEqual({ price: 10 })

        expect(model.doGenerateCalls).toHaveLength(1)
        expect(model.doGenerateCalls[0]?.tools?.map(tool => tool.name)).toContain(TEST_CEL_EXPRESSION_TOOL_NAME)
        expect(promptText(model.doGenerateCalls[0], 'user')).toContain('Memory expressions are CEL')
        expect(sources()).toEqual(['investigation', 'memory'])
    })

    it('should ask for confirmations until the outcome is trusted', async () => {
        const model = useTurns(learningTurn(6, rateLimitMemory), textTurn({ verdict: { type: 'confirm', explanation: 'Same rate limit' } }))
        const memory = createMemory(2)

        await callFailingWith(memory, 429, [{ qty: 3 }])
        await expect(callFailingWith(memory, 429, [{ qty: 5 }])).resolves.toEqual({ price: 10 })
        await expect(callFailingWith(memory, 429, [{ qty: 7 }])).resolves.toEqual({ price: 14 })

        expect(model.doGenerateCalls).toHaveLength(2)
        expect(promptText(model.doGenerateCalls[1], 'user')).toContain('Matcher: error.status == 429')
        expect(sources()).toEqual(['investigation', 'memoryConfirmation', 'memory'])
    })

    it('should stop matching a call that fails differently and learn it as a new failure', async () => {
        const model = useTurns(
            learningTurn(6, { matcher: 'error.status >= 400', builder: priceBuilder }),
            textTurn({ verdict: { type: 'adjust', explanation: 'A missing product, not a rate limit', matcher: 'error.status == 429', builder: null } }),
            learningTurn(0, { matcher: 'error.status == 404', builder: builderWithoutSteps('{"type": "result", "result": {"price": 0.0}}') }),
            textTurn({ verdict: { type: 'confirm', explanation: 'Same missing product' } }),
        )
        const memory = createMemory(2)

        await callFailingWith(memory, 429, [{ qty: 3 }])
        await expect(callFailingWith(memory, 404, [{ qty: 3 }])).resolves.toEqual({ price: 0 })
        await expect(callFailingWith(memory, 404, [{ qty: 5 }])).resolves.toEqual({ price: 0 })

        expect(promptText(model.doGenerateCalls[2], 'user')).toContain('The adjustment is saved')
        expect(promptText(model.doGenerateCalls[3], 'user')).toContain('Matcher: error.status == 404')
        expect(sources()).toEqual(['investigation', 'investigation', 'memoryConfirmation'])
    })

    it('should use an adjusted builder\'s outcome for a call the entry still matches', async () => {
        const model = useTurns(
            learningTurn(6, { matcher: 'error.status >= 400', builder: priceBuilder }),
            textTurn({ verdict: { type: 'adjust', explanation: 'Unavailable products are free', matcher: null, builder: builderWithoutSteps('{"type": "result", "result": {"price": error.status == 503 ? 0.0 : args[0].qty * 2.0}}') } }),
        )
        const memory = createMemory(2)

        await callFailingWith(memory, 429, [{ qty: 3 }])
        await expect(callFailingWith(memory, 503, [{ qty: 3 }])).resolves.toEqual({ price: 0 })

        expect(model.doGenerateCalls).toHaveLength(2)
        expect(sources()).toEqual(['investigation', 'memoryConfirmation'])
    })

    it('should fail the investigation and keep the entry when an adjusted builder builds no valid outcome for the call', async () => {
        const model = useTurns(
            learningTurn(6, { matcher: 'error.status >= 400', builder: priceBuilder }),
            textTurn({ verdict: { type: 'adjust', explanation: 'Unavailable products', matcher: null, builder: builderWithoutSteps('error.status == 503 ? {"type": "result"} : {"type": "result", "result": {"price": args[0].qty * 2.0}}') } }),
            textTurn({ verdict: { type: 'confirm', explanation: 'Same failure' } }),
        )
        const memory = createMemory(2)

        await callFailingWith(memory, 429, [{ qty: 3 }])
        await expect(callFailingWith(memory, 503, [{ qty: 3 }])).rejects.toThrow('The builder\'s result is not a valid outcome')
        await expect(callFailingWith(memory, 503, [{ qty: 3 }])).resolves.toEqual({ price: 6 })

        expect(promptText(model.doGenerateCalls[2], 'user')).toContain('Matcher: error.status >= 400')
        expect(sources()).toEqual(['investigation', 'memoryConfirmation'])
    })

    describe('with a builder whose step calls an investigation tool', () => {
        const discountMemory: LearnedExpressions = {
            matcher: 'error.status == 429',
            builder: {
                steps: [{ type: 'toolCall', name: 'discount', toolName: 'lookup_discount', inputExpression: '{"qty": args[0].qty}' }],
                outcomeExpression: '{"type": "result", "result": {"price": args[0].qty * 2.0 - steps.discount.percent}}',
            },
        }

        function lookupDiscountTool (execute: (input: { qty: number }) => { percent: number }): ReturnType<typeof defineTool<z.ZodObject<{ qty: z.ZodNumber }>, unknown, { percent: number }>> {
            return defineTool({ name: 'lookup_discount', description: 'Look up the discount for a quantity', parameters: z.object({ qty: z.number() }), execute })
        }

        it('should run the tool when reusing a trusted entry, without a provider call', async () => {
            const model = useTurns(learningTurn(6, discountMemory))
            const execute = jest.fn((_input: { qty: number }) => ({ percent: 1 }))
            const investigationTools = [lookupDiscountTool(execute)]
            const memory = createMemory(1)

            await expect(callFailingWith(memory, 429, [{ qty: 3 }], { investigationTools })).resolves.toEqual({ price: 6 })
            await expect(callFailingWith(memory, 429, [{ qty: 5 }], { investigationTools })).resolves.toEqual({ price: 9 })

            expect(execute).toHaveBeenCalledTimes(1)
            expect(execute.mock.calls[0]?.[0]).toEqual({ qty: 5 })
            expect(model.doGenerateCalls).toHaveLength(1)
            expect(sources()).toEqual(['investigation', 'memory'])
        })

        it('should mark the entry failed when the tool fails and show it to the investigation of the call', async () => {
            const model = useTurns(learningTurn(6, discountMemory), learningTurn(0, null))
            const investigationTools = [lookupDiscountTool(() => {
                throw new Error('discount service down')
            })]
            const memory = createMemory(1)

            await callFailingWith(memory, 429, [{ qty: 3 }], { investigationTools })
            await expect(callFailingWith(memory, 429, [{ qty: 5 }], { investigationTools })).resolves.toEqual({ price: 0 })

            expect(warn).toHaveBeenCalledWith(expect.stringContaining('Memory entry is now a failed entry, since its builder failed: Step "discount" calling lookup_discount failed'))
            expect(promptText(model.doGenerateCalls[1], 'user')).toContain('Memory written earlier for calls like this one failed and is no longer used.')
            expect(promptText(model.doGenerateCalls[1], 'user')).toContain('Its builder failed at')
            expect(model.doGenerateCalls).toHaveLength(2)
        })

        it('should keep the entry when the tool fails because the call aborted', async () => {
            const controller = new AbortController()
            const model = useTurns(learningTurn(6, discountMemory))
            const execute = jest.fn()
                .mockImplementationOnce(() => {
                    controller.abort(new Error('cancelled'))
                    throw new Error('discount service down')
                })
                .mockReturnValue({ percent: 1 })
            const investigationTools = [lookupDiscountTool(execute)]
            const memory = createMemory(1)

            await callFailingWith(memory, 429, [{ qty: 3 }], { investigationTools })
            await expect(callFailingWith(memory, 429, [{ qty: 5 }], { investigationTools }, controller.signal)).rejects.toThrow('cancelled')
            await expect(callFailingWith(memory, 429, [{ qty: 7 }], { investigationTools })).resolves.toEqual({ price: 13 })

            expect(model.doGenerateCalls).toHaveLength(1)
            expect(sources()).toEqual(['investigation', 'memory'])
        })
    })

    describe('when a call that waited for its limiter slot finds what another call remembered meanwhile', () => {
        // Holds the first call at the limiter, as if another task had the slot, while a second call learns the failure.
        async function callWaitingWhileAnotherLearns (memory: InvestigationMemory, waitingCallArgs: unknown[]): Promise<{ waitingCall: Promise<unknown>, limiterRuns: number }> {
            let reportFirstCallWaiting = (): void => undefined
            const firstCallWaiting = new Promise<void>(resolve => {
                reportFirstCallWaiting = resolve
            })
            let freeHeldSlot = (): void => undefined
            const heldSlotFree = new Promise<void>(resolve => {
                freeHeldSlot = resolve
            })
            let limiterRuns = 0
            const limiter: InvestigationLimiterLike = {
                run: async (task) => {
                    limiterRuns++
                    if (limiterRuns === 1) {
                        reportFirstCallWaiting()
                        await heldSlotFree
                    }
                    return await task()
                },
            }

            const waitingCall = callFailingWith(memory, 429, waitingCallArgs, { limiter })
            await firstCallWaiting
            await expect(callFailingWith(memory, 429, [{ qty: 3 }], { limiter })).resolves.toEqual({ price: 6 })
            freeHeldSlot()
            await waitingCall.catch(() => undefined)
            return { waitingCall, limiterRuns }
        }

        it('should reuse a trusted entry', async () => {
            const model = useTurns(learningTurn(6, rateLimitMemory))

            const { waitingCall } = await callWaitingWhileAnotherLearns(createMemory(1), [{ qty: 5 }])

            await expect(waitingCall).resolves.toEqual({ price: 10 })
            expect(model.doGenerateCalls).toHaveLength(1)
            expect(sources()).toEqual(['investigation', 'memory'])
        })

        it('should confirm an untrusted entry in the slot it already holds', async () => {
            const model = useTurns(learningTurn(6, rateLimitMemory), textTurn({ verdict: { type: 'confirm', explanation: 'Same rate limit' } }))

            const { waitingCall, limiterRuns } = await callWaitingWhileAnotherLearns(createMemory(2), [{ qty: 5 }])

            await expect(waitingCall).resolves.toEqual({ price: 10 })
            expect(model.doGenerateCalls).toHaveLength(2)
            expect(limiterRuns).toBe(2)
            expect(sources()).toEqual(['investigation', 'memoryConfirmation'])
        })

        it('should mark an entry failed when its builder fails and learn in the slot it already holds', async () => {
            const model = useTurns(learningTurn(6, rateLimitMemory), learningTurn(0, null))

            const { waitingCall, limiterRuns } = await callWaitingWhileAnotherLearns(createMemory(1), [{}])

            await expect(waitingCall).resolves.toEqual({ price: 0 })
            expect(model.doGenerateCalls).toHaveLength(2)
            expect(limiterRuns).toBe(2)
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('[ssandir/trypatch] Memory entry is now a failed entry, since its builder failed'))
            expect(sources()).toEqual(['investigation', 'investigation'])
        })
    })

    it('should give the model one retry when its expressions fail their check', async () => {
        const model = useTurns(learningTurn(6, { matcher: 'error.status == 500', builder: priceBuilder }), learningTurn(6, rateLimitMemory))
        const memory = createMemory(1)

        await callFailingWith(memory, 429, [{ qty: 3 }])
        await expect(callFailingWith(memory, 429, [{ qty: 5 }])).resolves.toEqual({ price: 10 })

        expect(promptText(model.doGenerateCalls[1], 'user')).toContain('The matcher returns false for the current call')
        expect(model.doGenerateCalls).toHaveLength(2)
    })

    it('should send no retry turn with expressionRetries 0', async () => {
        const model = useTurns(learningTurn(6, { matcher: 'error.status == 500', builder: priceBuilder }), learningTurn(10, null))
        const memory = createMemory(1, { expressionRetries: 0 })

        await callFailingWith(memory, 429, [{ qty: 3 }])
        await callFailingWith(memory, 429, [{ qty: 5 }])

        expect(promptText(model.doGenerateCalls[1], 'user')).not.toContain('failed their check')
        expect(model.doGenerateCalls).toHaveLength(2)
    })

    it('should share what one process learned with another through a store under the same namespace', async () => {
        const values = new Map<string, string>()
        const store = {
            get: (key: string) => Promise.resolve(values.get(key)),
            set: (key: string, value: string) => Promise.resolve(values.set(key, value)),
        }
        const model = useTurns(learningTurn(6, rateLimitMemory))

        await callFailingWith(createMemory(1, { store, namespace: 'pricing' }), 429, [{ qty: 3 }])
        await expect(callFailingWith(createMemory(1, { store, namespace: 'pricing' }), 429, [{ qty: 5 }])).resolves.toEqual({ price: 10 })

        expect([...values.keys()]).toEqual(['trypatch:memory:pricing'])
        expect(model.doGenerateCalls).toHaveLength(1)
        expect(sources()).toEqual(['investigation', 'memory'])
    })

    it('should show a confirmation when the entry\'s outcome was last used, by an earlier confirmation too', async () => {
        const rememberedAt = new Date('2026-12-01T10:00:00Z')
        const confirmedAt = new Date(rememberedAt.getTime() + MATCH_RECORD_INTERVAL_MS)
        jest.useFakeTimers({ now: rememberedAt, doNotFake: ['queueMicrotask', 'nextTick'] })
        const confirmTurn = textTurn({ verdict: { type: 'confirm', explanation: 'Same rate limit' } })
        const model = useTurns(learningTurn(6, rateLimitMemory), confirmTurn, confirmTurn)
        const memory = createMemory(3)

        await callFailingWith(memory, 429, [{ qty: 3 }])
        jest.setSystemTime(confirmedAt)
        await callFailingWith(memory, 429, [{ qty: 5 }])
        await callFailingWith(memory, 429, [{ qty: 7 }])

        expect(promptText(model.doGenerateCalls[1], 'user')).toContain(`Remembered at ${rememberedAt.toISOString()}, last matched a call at ${rememberedAt.toISOString()}`)
        expect(promptText(model.doGenerateCalls[2], 'user')).toContain(`last matched a call at ${confirmedAt.toISOString()}`)
    })

    it('should still return a trusted outcome when recording its reuse fails to write', async () => {
        const values = new Map<string, string>()
        const store = {
            get: (key: string) => Promise.resolve(values.get(key)),
            set: jest.fn((key: string, value: string) => Promise.resolve(values.set(key, value))),
        }
        useTurns(learningTurn(6, rateLimitMemory))
        const memory = createMemory(1, { store, namespace: 'pricing' })
        await callFailingWith(memory, 429, [{ qty: 3 }])
        store.set.mockRejectedValue(new Error('Store unavailable'))
        jest.useFakeTimers({ now: Date.now() + MATCH_RECORD_INTERVAL_MS, doNotFake: ['queueMicrotask', 'nextTick'] })

        await expect(callFailingWith(memory, 429, [{ qty: 5 }])).resolves.toEqual({ price: 10 })

        expect(store.set).toHaveBeenCalledTimes(2)
        expect(warn).toHaveBeenCalledWith('[ssandir/trypatch] Couldn\'t record when a remembered failure last matched under trypatch:memory:pricing', expect.any(Error))
        expect(sources()).toEqual(['investigation', 'memory'])
    })

    it('should not remember a failure whose expressions fail twice or that the model declines to remember', async () => {
        const failingMemory = { matcher: 'error.status == 500', builder: priceBuilder }
        const model = useTurns(learningTurn(6, failingMemory), learningTurn(6, failingMemory), learningTurn(10, null), learningTurn(14, null))
        const memory = createMemory(1)

        await expect(callFailingWith(memory, 429, [{ qty: 3 }])).resolves.toEqual({ price: 6 })
        await callFailingWith(memory, 429, [{ qty: 5 }])
        await callFailingWith(memory, 429, [{ qty: 7 }])

        expect(warn).toHaveBeenCalledWith('[ssandir/trypatch] Memory expressions still fail their check, so this failure isn\'t remembered: The matcher returns false for the current call; it must be true for it.')
        expect(model.doGenerateCalls).toHaveLength(4)
    })

    it('should mark a trusted entry failed when its payload stops fitting resultSchema and investigate the call instead', async () => {
        const model = useTurns(learningTurn(6, { matcher: 'error.status == 429', builder: builderWithoutSteps('{"type": "result", "result": {"price": args[0].price}}') }), learningTurn(0, null))
        const memory = createMemory(1)

        await callFailingWith(memory, 429, [{ price: 6 }])
        await expect(callFailingWith(memory, 429, [{ price: 'six' }])).resolves.toEqual({ price: 0 })

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('[ssandir/trypatch] Memory entry is now a failed entry, since its builder failed: The builder\'s result is not a valid outcome'))
        expect(model.doGenerateCalls).toHaveLength(2)
    })

    it('should not remember an outcome that doesn\'t fit resultSchema, without a retry turn', async () => {
        const model = useTurns(
            textTurn({ outcome: { type: 'result', explanation: 'Guessed', result: { price: 'six' } }, memory: { matcher: 'true', builder: builderWithoutSteps('{"type": "result", "result": {"price": "six"}}') } }),
            learningTurn(0, null),
        )
        const memory = createMemory(1)

        await expect(callFailingWith(memory, 429, [{ qty: 3 }])).rejects.toThrow()
        await callFailingWith(memory, 429, [{ qty: 3 }])

        expect(model.doGenerateCalls).toHaveLength(2)
    })

    it('should mark an entry failed when its builder fails and investigate the call instead', async () => {
        const model = useTurns(learningTurn(6, rateLimitMemory), learningTurn(0, null))
        const memory = createMemory(1)

        await callFailingWith(memory, 429, [{ qty: 3 }])
        await expect(callFailingWith(memory, 429, [{}])).resolves.toEqual({ price: 0 })

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('[ssandir/trypatch] Memory entry is now a failed entry, since its builder failed: CEL evaluation failed'))
        expect(model.doGenerateCalls).toHaveLength(2)
    })
    it('should mark a trusted entry failed when its result tool fails, and show it to the investigation of the next matching call', async () => {
        const model = useTurns(fetchPriceLearningTurn(), learningTurn(0, null))
        const memory = createMemory(1)
        const resultTools = [fetchPriceTool(() => ({ price: 6 }), throwLayoutChanged)]

        await expect(callFailingWith(memory, 429, [{ qty: 3 }], { resultTools })).resolves.toEqual({ price: 6 })
        await expect(callFailingWith(memory, 429, [{ qty: 3 }], { resultTools })).rejects.toThrow('layout changed')
        await expect(callFailingWith(memory, 429, [{ qty: 3 }], { resultTools })).resolves.toEqual({ price: 0 })

        expect(warn).toHaveBeenCalledWith('[ssandir/trypatch] Memory entry is now a failed entry, since its result tool fetch_price failed', new Error('layout changed'))
        expect(promptText(model.doGenerateCalls[1], 'user')).toContain('The result tool fetch_price in its outcome failed at')
        expect(model.doGenerateCalls).toHaveLength(2)
        expect(sources()).toEqual(['investigation', 'memory', 'investigation'])
    })

    describe('when the earliest matching entry\'s builder fails and a later entry matches the call too', () => {
        const quantityMemory = { matcher: 'error.status == 429 && "qty" in args[0]', builder: priceBuilder }
        const listedPriceMemory = { matcher: 'error.status == 429', builder: builderWithoutSteps('{"type": "result", "result": {"price": "price" in args[0] ? args[0].price : 7.0}}') }

        it('should use a trusted later entry without a limiter slot or a provider call', async () => {
            const model = useTurns(learningTurn(6, quantityMemory), learningTurn(5, listedPriceMemory))
            const limiter: InvestigationLimiterLike = { run: jest.fn(async task => await task()) }
            const memory = createMemory(1)

            await callFailingWith(memory, 429, [{ qty: 3 }], { limiter })
            await callFailingWith(memory, 429, [{ price: 5 }], { limiter })
            await expect(callFailingWith(memory, 429, [{ qty: 'three' }], { limiter })).resolves.toEqual({ price: 7 })

            expect(limiter.run).toHaveBeenCalledTimes(2)
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('[ssandir/trypatch] Memory entry is now a failed entry, since its builder failed'))
            expect(model.doGenerateCalls).toHaveLength(2)
            expect(sources()).toEqual(['investigation', 'investigation', 'memory'])
        })

        it('should confirm an untrusted later entry, showing the failed one', async () => {
            const model = useTurns(learningTurn(6, quantityMemory), learningTurn(5, listedPriceMemory), textTurn({ verdict: { type: 'confirm', explanation: 'Same rate limit' } }))
            const memory = createMemory(2)

            await callFailingWith(memory, 429, [{ qty: 3 }])
            await callFailingWith(memory, 429, [{ price: 5 }])
            await expect(callFailingWith(memory, 429, [{ qty: 'three' }])).resolves.toEqual({ price: 7 })

            expect(promptText(model.doGenerateCalls[2], 'user')).toContain('Matcher: error.status == 429\\n')
            expect(promptText(model.doGenerateCalls[2], 'user')).toContain('Its builder failed at')
            expect(sources()).toEqual(['investigation', 'investigation', 'memoryConfirmation'])
        })
    })

    it('should keep a failed entry after a new entry is learned for its calls, and show both once that one fails too', async () => {
        const model = useTurns(
            learningTurn(6, rateLimitMemory),
            learningTurn(0, { matcher: 'error.status == 429', builder: builderWithoutSteps('{"type": "result", "result": {"price": args[0].price}}') }),
            learningTurn(1, null),
        )
        const memory = createMemory(1)

        await callFailingWith(memory, 429, [{ qty: 3 }])
        await expect(callFailingWith(memory, 429, [{ price: 0 }])).resolves.toEqual({ price: 0 })
        await expect(callFailingWith(memory, 429, [{ cost: 1 }])).resolves.toEqual({ price: 1 })

        expect(promptText(model.doGenerateCalls[2], 'user')).toContain('1. Matcher: error.status == 429')
        expect(promptText(model.doGenerateCalls[2], 'user')).toContain('2. Matcher: error.status == 429')
        expect(sources()).toEqual(['investigation', 'investigation', 'investigation'])
    })

    it('should give a call its own learned outcome when another call remembers a matching entry during its turn, and match the earlier entry next', async () => {
        const tripledPrice = { matcher: 'error.status == 429', builder: builderWithoutSteps('{"type": "result", "result": {"price": args[0].qty * 3.0}}') }
        const model = useTurns(mockToolCallTurn('wait_for_other_call', {}), learningTurn(6, rateLimitMemory), learningTurn(9, tripledPrice))
        let reportWaiting = (): void => undefined
        const waiting = new Promise<void>(resolve => {
            reportWaiting = resolve
        })
        let finishWaiting = (): void => undefined
        const waitFinished = new Promise<void>(resolve => {
            finishWaiting = resolve
        })
        const investigationTools = [defineTool({
            name: 'wait_for_other_call',
            description: 'Holds this learning turn open while another call learns the failure',
            execute: async () => {
                reportWaiting()
                await waitFinished
                return 'done'
            },
        })]
        const memory = createMemory(1)

        const laterLearningCall = callFailingWith(memory, 429, [{ qty: 3 }], { investigationTools })
        await waiting
        await expect(callFailingWith(memory, 429, [{ qty: 3 }])).resolves.toEqual({ price: 6 })
        finishWaiting()

        await expect(laterLearningCall).resolves.toEqual({ price: 9 })
        await expect(callFailingWith(memory, 429, [{ qty: 4 }])).resolves.toEqual({ price: 8 })
        expect(model.doGenerateCalls).toHaveLength(3)
        expect(sources()).toEqual(['investigation', 'investigation', 'memory'])
    })

    it('should mark the entry a learned outcome remembered failed once its result tool fails', async () => {
        const model = useTurns(fetchPriceLearningTurn(), learningTurn(0, null))
        const memory = createMemory(1)
        const resultTools = [fetchPriceTool(throwLayoutChanged)]

        await expect(callFailingWith(memory, 429, [{ qty: 3 }], { resultTools })).rejects.toThrow('layout changed')
        await expect(callFailingWith(memory, 429, [{ qty: 3 }], { resultTools })).resolves.toEqual({ price: 0 })

        expect(warn).toHaveBeenCalledWith('[ssandir/trypatch] Memory entry is now a failed entry, since its result tool fetch_price failed', new Error('layout changed'))
        expect(model.doGenerateCalls).toHaveLength(2)
        expect(sources()).toEqual(['investigation', 'investigation'])
    })

    it('should confirm a matching call while the learned outcome\'s result tool is still running', async () => {
        const model = useTurns(fetchPriceLearningTurn(), textTurn({ verdict: { type: 'confirm', explanation: 'Same moved page' } }))
        let reportFirstFetchStarted = (): void => undefined
        const firstFetchStarted = new Promise<void>(resolve => {
            reportFirstFetchStarted = resolve
        })
        let finishFirstFetch = (): void => undefined
        const firstFetchFinished = new Promise<void>(resolve => {
            finishFirstFetch = resolve
        })
        let fetches = 0
        const resultTools = [defineTool({
            name: 'fetch_price',
            description: 'Fetch the price from the new page',
            execute: async () => {
                fetches++
                if (fetches === 1) {
                    reportFirstFetchStarted()
                    await firstFetchFinished
                }
                return { price: 6 }
            },
        })]
        const memory = createMemory(2)

        const learningCall = callFailingWith(memory, 429, [{ qty: 3 }], { resultTools })
        await firstFetchStarted
        await expect(callFailingWith(memory, 429, [{ qty: 3 }], { resultTools })).resolves.toEqual({ price: 6 })
        finishFirstFetch()

        await expect(learningCall).resolves.toEqual({ price: 6 })
        expect(model.doGenerateCalls).toHaveLength(2)
        expect(sources()).toEqual(['memoryConfirmation', 'investigation'])
    })

    it('should keep remembering an outcome that is a custom error', async () => {
        class RateLimitedError extends Error {}
        const model = useTurns(textTurn({
            outcome: { type: 'error', explanation: 'Rate limited until the window resets', error: 'RateLimitedError', errorSchema: {} },
            memory: { matcher: 'error.status == 429', builder: builderWithoutSteps('{"type": "error", "error": "RateLimitedError", "errorSchema": {}}') },
        }))
        const memory = createMemory(1)
        const customErrors = [{ name: 'RateLimitedError', errorConstructor: RateLimitedError }]

        await expect(callFailingWith(memory, 429, [{ qty: 3 }], { customErrors })).rejects.toThrow(RateLimitedError)
        await expect(callFailingWith(memory, 429, [{ qty: 3 }], { customErrors })).rejects.toThrow(RateLimitedError)

        expect(model.doGenerateCalls).toHaveLength(1)
        expect(sources()).toEqual(['investigation', 'memory'])
    })

    it('should keep an entry whose result tool fails because the call aborted', async () => {
        const controller = new AbortController()
        const model = useTurns(fetchPriceLearningTurn())
        const memory = createMemory(1)
        const resultTools = [fetchPriceTool(
            () => ({ price: 6 }),
            () => {
                controller.abort(new Error('cancelled'))
                return throwLayoutChanged()
            },
            () => ({ price: 8 }),
        )]

        await callFailingWith(memory, 429, [{ qty: 3 }], { resultTools })
        await expect(callFailingWith(memory, 429, [{ qty: 3 }], { resultTools }, controller.signal)).rejects.toThrow('cancelled')
        await expect(callFailingWith(memory, 429, [{ qty: 3 }], { resultTools })).resolves.toEqual({ price: 8 })

        expect(model.doGenerateCalls).toHaveLength(1)
        expect(sources()).toEqual(['investigation', 'memory'])
    })
})
