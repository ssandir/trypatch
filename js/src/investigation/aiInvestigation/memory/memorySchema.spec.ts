import { z } from 'zod/v4'
import { buildOutcomeEnvelopeSchema } from '../outcomeSchema'
import { parseConfirmationVerdict, parseLearningResponse, withLearnedExpressions } from './memorySchema'
import { builderWithoutSteps } from '../../../test/memoryBuilder'

describe('memorySchema', () => {
    describe('parseLearningResponse', () => {
        const learningEnvelope = withLearnedExpressions(buildOutcomeEnvelopeSchema({ resultSchema: z.object({ price: z.number() }) }))
        const outcome = { type: 'result', explanation: 'Rate limited, so the cached price applies', result: { price: 6 } }

        it('should accept an outcome with learned expressions or with memory set to null', () => {
            const memory = { matcher: 'error.status == 429', builder: builderWithoutSteps('{"type": "result", "result": {"price": args[0].qty * 2.0}}') }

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
            [{ type: 'adjust', explanation: 'Price depends on region', matcher: null, builder: builderWithoutSteps('{"type": "result", "result": {"price": 1.0}}') }],
            [{ type: 'adjust', explanation: 'A 429 from the inventory API, not pricing', matcher: 'error.status == 429 && !error.message.contains("inventory")', builder: null }],
        ])('should return the verdict %o', (verdict) => {
            expect(parseConfirmationVerdict({ verdict })).toStrictEqual(verdict)
        })

        it('should reject an adjustment missing one of its expressions', () => {
            expect(() => parseConfirmationVerdict({ verdict: { type: 'adjust', explanation: 'Different failure', matcher: 'true' } })).toThrow(/confirmation verdict/)
        })
    })
})
