import { z } from 'zod/v4'
import { buildOutcomeEnvelopeSchema } from '../outcomeSchema'
import { parseConfirmationVerdict, parseLearningResponse, withLearnedExpressions } from './memorySchema'

describe('memorySchema', () => {
    describe('parseLearningResponse', () => {
        const learningEnvelope = withLearnedExpressions(buildOutcomeEnvelopeSchema({ resultSchema: z.object({ price: z.number() }) }))
        const outcome = { type: 'result', explanation: 'Rate limited, so the cached price applies', result: { price: 6 } }

        it('should accept an outcome with learned expressions or with memory set to null', () => {
            const memory = { matcher: 'error.status == 429', builder: '{"type": "result", "result": {"price": args[0].qty * 2.0}}' }

            expect(parseLearningResponse({ outcome, memory }, learningEnvelope)).toStrictEqual({ outcome, memory })
            expect(parseLearningResponse({ outcome, memory: null }, learningEnvelope)).toStrictEqual({ outcome, memory: null })
        })

        it.each([
            ['memory is missing', { outcome }],
            ['the builder is missing', { outcome, memory: { matcher: 'true' } }],
        ])('should reject a response where %s', (_label, response) => {
            expect(() => parseLearningResponse(response, learningEnvelope)).toThrow(/learning response/)
        })
    })

    describe('parseConfirmationVerdict', () => {
        it.each([
            [{ type: 'confirm', explanation: 'Same rate limit' }],
            [{ type: 'adjustBuilder', explanation: 'Price depends on region', builder: '{"type": "result", "result": {"price": 1.0}}' }],
            [{ type: 'exclude', explanation: 'A 429 from the inventory API, not pricing', exclusion: 'error.message.contains("inventory")' }],
        ])('should return the verdict %o', (verdict) => {
            expect(parseConfirmationVerdict({ verdict })).toStrictEqual(verdict)
        })

        it('should reject a verdict missing its expression', () => {
            expect(() => parseConfirmationVerdict({ verdict: { type: 'exclude', explanation: 'Different failure' } })).toThrow(/confirmation verdict/)
        })
    })
})
