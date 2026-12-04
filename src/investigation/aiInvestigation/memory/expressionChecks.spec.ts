import { z } from 'zod/v4'
import { compileCelMatcher, type CelCallVariables } from '../cel'
import { buildOutcomeEnvelopeSchema, type InvestigationOutcome } from '../outcomeSchema'
import { builderWithoutSteps } from '../../../test/memoryBuilder'
import { compileBuilder } from './builder'
import { compileAdjustedExpressions, compileLearnedExpressions } from './expressionChecks'
import type { MemoryEntry } from './entries'
import type { BuilderSource } from './memorySchema'
import type { OutcomeCheckContext } from './types'

describe('expressionChecks', () => {
    const resultSchema = z.object({ price: z.number() })
    const outcomeEnvelopeSchema = buildOutcomeEnvelopeSchema({ resultSchema })
    const callByName = jest.fn<Promise<unknown>, [string, unknown]>()

    function callWith (status: number, qty: number): CelCallVariables {
        return {
            error: { name: 'HttpError', message: 'Request failed', status },
            args: [{ qty }],
            methodName: 'getQuote',
            methodMetadata: { static: false, private: false },
            timing: { startedAt: new Date('2026-11-30T10:00:00Z'), durationMs: 40 },
        }
    }
    function contextFor (celVariables: CelCallVariables): OutcomeCheckContext {
        return {
            celVariables,
            outcomeEnvelopeSchema,
            payloadSchemas: { resultSchema },
            toolset: { callByName },
        }
    }
    const outcome: InvestigationOutcome = { type: 'result', explanation: 'Rate limited, so the list price applies', result: { price: 6 } }
    const priceBuilder = builderWithoutSteps('{"type": "result", "result": {"price": args[0].qty * 2.0}}')
    // Builds a wrong outcome, which only running its tool step would reveal.
    const discountedPriceBuilder: BuilderSource = {
        steps: [{ type: 'toolCall', name: 'discount', toolName: 'lookup_discount', inputExpression: '{"qty": args[0].qty}' }],
        outcomeExpression: '{"type": "result", "result": {"price": 1.0 - steps.discount.percent}}',
    }

    afterEach(() => {
        jest.clearAllMocks()
    })

    describe('compileLearnedExpressions', () => {
        it('should compile a matcher that accepts the call and a builder that reproduces the outcome', async () => {
            const { matcher, builder } = await compileLearnedExpressions({ matcher: 'error.status == 429', builder: priceBuilder }, outcome, contextFor(callWith(429, 3)))

            expect(matcher.source).toBe('error.status == 429')
            expect(builder.source).toBe(priceBuilder)
        })

        it('should only compile a builder with tool steps, without running its tools', async () => {
            const { builder } = await compileLearnedExpressions({ matcher: 'true', builder: discountedPriceBuilder }, outcome, contextFor(callWith(429, 3)))

            expect(builder.steps).toHaveLength(1)
            expect(callByName).not.toHaveBeenCalled()
        })

        it.each([
            ['a matcher that rejects the call', { matcher: 'error.status == 500', builder: priceBuilder }, 'The matcher returns false for the current call'],
            ['a builder with a different outcome', { matcher: 'true', builder: builderWithoutSteps('{"type": "result", "result": {"price": 1.0}}') }, 'The builder doesn\'t reproduce your outcome'],
            ['a builder that returns no map', { matcher: 'true', builder: builderWithoutSteps('"cached"') }, 'The builder must return the outcome as a map'],
            ['a builder whose result is no valid outcome', { matcher: 'true', builder: builderWithoutSteps('{"type": "result"}') }, 'The builder\'s result is not a valid outcome'],
            ['a builder whose payload doesn\'t fit resultSchema', { matcher: 'true', builder: builderWithoutSteps('{"type": "result", "result": {"price": "6"}}') }, 'The builder\'s result is not a valid outcome'],
        ])('should reject %s', async (_label, expressions, message) => {
            await expect(compileLearnedExpressions(expressions, outcome, contextFor(callWith(429, 3)))).rejects.toThrow(message)
        })
    })

    describe('compileAdjustedExpressions', () => {
        const entry: MemoryEntry = {
            id: 'entry-1',
            matcher: compileCelMatcher('error.status >= 400 && error.status != 503'),
            builder: compileBuilder(priceBuilder),
            confirmations: 1,
            explanation: outcome.explanation,
            firstCall: callWith(429, 3),
            nonMatchingCalls: [callWith(503, 3)],
            failedCalls: [],
            rememberedAt: new Date('2026-11-30T10:00:00Z'),
            lastMatchedAt: new Date('2026-11-30T10:00:00Z'),
        }

        const regionalBuilder = builderWithoutSteps('{"type": "result", "result": {"price": error.status == 404 ? 0.0 : args[0].qty * 2.0}}')

        it.each([
            ['a builder for a call it still matches', { matcher: null, builder: regionalBuilder }, true],
            ['a matcher that stops matching this call', { matcher: 'error.status == 429', builder: null }, false],
            ['both, widening the matcher to this call', { matcher: 'error.status == 429 || error.status == 404', builder: regionalBuilder }, true],
        ])('should accept %s', async (_label, sources, acceptsCurrentCall) => {
            expect((await compileAdjustedExpressions(sources, entry, contextFor(callWith(404, 3)))).acceptsCurrentCall).toBe(acceptsCurrentCall)
        })

        it('should skip the first call\'s outcome check for a builder with tool steps, without running its tools', async () => {
            const adjusted = await compileAdjustedExpressions({ matcher: null, builder: discountedPriceBuilder }, entry, contextFor(callWith(404, 3)))

            expect(adjusted.builder.source).toBe(discountedPriceBuilder)
            expect(callByName).not.toHaveBeenCalled()
        })

        it.each([
            ['no replacement', { matcher: null, builder: null }, 'must replace the matcher, the builder or both'],
            ['a matcher that rejects the first remembered call', { matcher: 'error.status == 500', builder: null }, 'returns false for the first remembered call'],
            ['a matcher that accepts a call it must not match', { matcher: 'error.status != 404', builder: null }, 'returns true for call 1 the matcher must not match'],
            ['a builder that changes the first call\'s outcome', { matcher: null, builder: builderWithoutSteps('{"type": "result", "result": {"price": 0.0}}') }, 'changes the outcome for the first remembered call'],
        ])('should reject %s', async (_label, sources, message) => {
            await expect(compileAdjustedExpressions(sources, entry, contextFor(callWith(404, 3)))).rejects.toThrow(message)
        })
    })
})
