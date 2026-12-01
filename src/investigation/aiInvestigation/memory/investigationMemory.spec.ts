import { z } from 'zod/v4'
import { Logger } from '../../../logger'
import { mockCallTiming } from '../../../test/mockCallTiming'
import { mockLanguageModel, mockTurn, promptText, type MockGenerateResult } from '../../../test/mockLanguageModel'
import { mockMethodDescriptor } from '../../../test/mockMethodDecoratorContext'
import type { ResolvedOutcome } from '../../../types'
import { buildInvestigationContext } from '../../investigationContext'
import { createLanguageModel } from '../providers/languageModel/createLanguageModel'
import { runAiInvestigation } from '../runAiInvestigation'
import { TEST_CEL_EXPRESSION_TOOL_NAME } from '../tools/builtin'
import { InvestigationMemory } from './investigationMemory'
import type { InvestigationMemoryOptions } from './types'

jest.mock('../providers/languageModel/createLanguageModel')

class HttpError extends Error {
    constructor (readonly status: number) {
        super(`Request failed with status ${status}`)
    }
}

describe('InvestigationMemory', () => {
    const priceBuilder = '{"type": "result", "result": {"price": args[0].qty * 2.0}}'
    const rateLimitMemory = { matcher: 'error.status == 429', builder: priceBuilder }
    const warn = jest.fn()
    const onAiInvestigationEnd = jest.fn<undefined, [unknown, ResolvedOutcome]>()

    function textTurn (response: unknown): MockGenerateResult {
        return mockTurn([{ type: 'text', text: JSON.stringify(response) }])
    }

    function learningTurn (price: number, memory: { matcher: string, builder: string } | null): MockGenerateResult {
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

    async function callFailingWith (memory: InvestigationMemory, status: number, args: unknown[]): Promise<unknown> {
        const ctx = buildInvestigationContext(new HttpError(status), mockMethodDescriptor('getQuote'), undefined, args, mockCallTiming())
        return await runAiInvestigation(ctx, {
            investigationProvider: { provider: 'openai', apiKey: 'test-key' },
            resultSchema: z.object({ price: z.number() }),
            onAiInvestigationEnd,
        }, undefined, undefined, memory)
    }

    function sources (): string[] {
        return onAiInvestigationEnd.mock.calls.map(([, outcome]) => outcome.source)
    }

    afterEach(() => {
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
            learningTurn(0, { matcher: 'error.status == 404', builder: '{"type": "result", "result": {"price": 0.0}}' }),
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
            textTurn({ verdict: { type: 'adjust', explanation: 'Unavailable products are free', matcher: null, builder: '{"type": "result", "result": {"price": error.status == 503 ? 0.0 : args[0].qty * 2.0}}' } }),
        )
        const memory = createMemory(2)

        await callFailingWith(memory, 429, [{ qty: 3 }])
        await expect(callFailingWith(memory, 503, [{ qty: 3 }])).resolves.toEqual({ price: 0 })

        expect(model.doGenerateCalls).toHaveLength(2)
        expect(sources()).toEqual(['investigation', 'memoryConfirmation'])
    })

    it('should let calls matching an entry under confirmation wait for it instead of asking again', async () => {
        const model = useTurns(learningTurn(6, rateLimitMemory), textTurn({ verdict: { type: 'confirm', explanation: 'Same rate limit' } }))
        const memory = createMemory(2)

        await callFailingWith(memory, 429, [{ qty: 3 }])
        const results = await Promise.all([callFailingWith(memory, 429, [{ qty: 5 }]), callFailingWith(memory, 429, [{ qty: 7 }])])

        expect(results).toEqual([{ price: 10 }, { price: 14 }])
        expect(model.doGenerateCalls).toHaveLength(2)
        expect(sources()).toEqual(['investigation', 'memoryConfirmation', 'memory'])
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

    it('should forget a trusted entry whose payload stops fitting resultSchema and investigate the call instead', async () => {
        const model = useTurns(learningTurn(6, { matcher: 'error.status == 429', builder: '{"type": "result", "result": {"price": args[0].price}}' }), learningTurn(0, null))
        const memory = createMemory(1)

        await callFailingWith(memory, 429, [{ price: 6 }])
        await expect(callFailingWith(memory, 429, [{ price: 'six' }])).resolves.toEqual({ price: 0 })

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('[ssandir/trypatch] Forgetting a remembered failure whose builder failed: The builder\'s result is not a valid outcome'))
        expect(model.doGenerateCalls).toHaveLength(2)
    })

    it('should not remember an outcome that doesn\'t fit resultSchema, without a retry turn', async () => {
        const model = useTurns(
            textTurn({ outcome: { type: 'result', explanation: 'Guessed', result: { price: 'six' } }, memory: { matcher: 'true', builder: '{"type": "result", "result": {"price": "six"}}' } }),
            learningTurn(0, null),
        )
        const memory = createMemory(1)

        await expect(callFailingWith(memory, 429, [{ qty: 3 }])).rejects.toThrow()
        await callFailingWith(memory, 429, [{ qty: 3 }])

        expect(model.doGenerateCalls).toHaveLength(2)
    })

    it('should forget an entry whose builder fails and investigate the call instead', async () => {
        const model = useTurns(learningTurn(6, rateLimitMemory), learningTurn(0, null))
        const memory = createMemory(1)

        await callFailingWith(memory, 429, [{ qty: 3 }])
        await expect(callFailingWith(memory, 429, [{}])).resolves.toEqual({ price: 0 })

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('[ssandir/trypatch] Forgetting a remembered failure whose builder failed: CEL evaluation failed'))
        expect(model.doGenerateCalls).toHaveLength(2)
    })
})
