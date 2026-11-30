import { z } from 'zod/v4'
import { compileCelBuilder, compileCelMatcher, type CelCallVariables } from '../cel'
import { buildOutcomeEnvelopeSchema, type InvestigationOutcome } from '../outcomeSchema'
import { compileAdjustedExpressions, compileLearnedExpressions } from './expressionChecks'
import type { MemoryEntry } from './entries'
import type { OutcomeCheckContext } from './types'

describe('expressionChecks', () => {
    const resultSchema = z.object({ price: z.number() })
    const outcomeEnvelopeSchema = buildOutcomeEnvelopeSchema({ resultSchema })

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
            validateOutcomePayload: (candidate) => {
                if (candidate.type === 'result') {
                    resultSchema.parse(candidate.result)
                }
            },
        }
    }
    const outcome: InvestigationOutcome = { type: 'result', explanation: 'Rate limited, so the list price applies', result: { price: 6 } }
    const priceBuilder = '{"type": "result", "result": {"price": args[0].qty * 2.0}}'

    describe('compileLearnedExpressions', () => {
        it('should compile a matcher that accepts the call and a builder that reproduces the outcome', () => {
            const { matcher, builder } = compileLearnedExpressions({ matcher: 'error.status == 429', builder: priceBuilder }, outcome, contextFor(callWith(429, 3)))

            expect(matcher.source).toBe('error.status == 429')
            expect(builder.source).toBe(priceBuilder)
        })

        it.each([
            ['a matcher that rejects the call', { matcher: 'error.status == 500', builder: priceBuilder }, 'The matcher returns false for the current call'],
            ['a builder with a different outcome', { matcher: 'true', builder: '{"type": "result", "result": {"price": 1.0}}' }, 'The builder doesn\'t reproduce your outcome'],
            ['a builder that returns no map', { matcher: 'true', builder: '"cached"' }, 'The builder must return the outcome as a map'],
            ['a builder whose result is no valid outcome', { matcher: 'true', builder: '{"type": "result"}' }, 'The builder\'s result is not a valid outcome'],
            ['a builder whose payload doesn\'t fit resultSchema', { matcher: 'true', builder: '{"type": "result", "result": {"price": "6"}}' }, 'The builder\'s result is not a valid outcome'],
        ])('should reject %s', (_label, expressions, message) => {
            expect(() => compileLearnedExpressions(expressions, outcome, contextFor(callWith(429, 3)))).toThrow(message)
        })
    })

    describe('compileAdjustedExpressions', () => {
        const entry: MemoryEntry = {
            id: 'entry-1',
            matcher: compileCelMatcher('error.status >= 400 && error.status != 503'),
            builder: compileCelBuilder(priceBuilder),
            confirmations: 1,
            explanation: outcome.explanation,
            firstCall: callWith(429, 3),
            nonMatchingCalls: [callWith(503, 3)],
        }

        const regionalBuilder = '{"type": "result", "result": {"price": error.status == 404 ? 0.0 : args[0].qty * 2.0}}'

        it.each([
            ['a builder for a call it still matches', { matcher: null, builder: regionalBuilder }, true],
            ['a matcher that stops matching this call', { matcher: 'error.status == 429', builder: null }, false],
            ['both, widening the matcher to this call', { matcher: 'error.status == 429 || error.status == 404', builder: regionalBuilder }, true],
        ])('should accept %s', (_label, sources, matchesCall) => {
            expect(compileAdjustedExpressions(sources, entry, contextFor(callWith(404, 3))).matchesCall).toBe(matchesCall)
        })

        it.each([
            ['no replacement', { matcher: null, builder: null }, 'must replace the matcher, the builder or both'],
            ['a matcher that rejects the first remembered call', { matcher: 'error.status == 500', builder: null }, 'returns false for the first remembered call'],
            ['a matcher that accepts a call it must not match', { matcher: 'error.status != 404', builder: null }, 'returns true for call 1 the matcher must not match'],
            ['a builder that changes the first call\'s outcome', { matcher: null, builder: '{"type": "result", "result": {"price": 0.0}}' }, 'changes the outcome for the first remembered call'],
            ['a builder that builds no valid outcome for a call it still matches', { matcher: null, builder: 'error.status == 404 ? {"type": "result"} : {"type": "result", "result": {"price": args[0].qty * 2.0}}' }, 'not a valid outcome'],
        ])('should reject %s', (_label, sources, message) => {
            expect(() => compileAdjustedExpressions(sources, entry, contextFor(callWith(404, 3)))).toThrow(message)
        })
    })
})
