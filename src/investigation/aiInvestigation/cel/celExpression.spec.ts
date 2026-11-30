import { CelExpressionError } from './CelExpressionError'
import { compileCelBuilder, compileCelMatcher } from './celExpression'
import type { CelCallVariables } from './types'

const variables: CelCallVariables = {
    error: { name: 'HttpError', message: 'Rate limit exceeded', status: 429 },
    args: [{ productId: 'p-1', qty: 3 }],
    methodName: 'getQuote',
    methodMetadata: { className: 'PricingService', static: false, private: false },
    timing: { startedAt: new Date('2026-11-30T10:00:00Z'), durationMs: 1200 },
}

describe('celExpression', () => {
    describe('compileCelMatcher', () => {
        it('should evaluate to the matcher result for the call', () => {
            const matcher = compileCelMatcher('error.status == 429 && args[0].productId == "p-1" && methodName == "getQuote" && timing.durationMs > 1000.0')

            expect(matcher.evaluate(variables)).toBe(true)
            expect(matcher.evaluate({ ...variables, error: { name: 'HttpError', status: 500 } })).toBe(false)
        })

        it.each([
            ['invalid syntax', 'error.status === 429', /^Invalid CEL expression: /],
            ['a non-bool type', '"always"', 'CEL expression must return bool or dyn, but returns string'],
            ['an expression past the size limit', Array.from({ length: 300 }, (_, index) => `error.status == ${index}`).join(' || '), /maxAstNodes/],
        ])('should reject %s at compile time', (_label, source, message) => {
            expect(() => compileCelMatcher(source)).toThrow(message)
        })

        it('should reject a dyn result that turns out not to be a bool', () => {
            expect(() => compileCelMatcher('error.message').evaluate(variables)).toThrow('CEL matcher must return a bool, but returned string')
        })

        it('should wrap evaluation failures with the library message', () => {
            expect(() => compileCelMatcher('error.code == "E1"').evaluate(variables)).toThrow(/^CEL evaluation failed: No such key: code/)
        })
    })

    describe('compileCelBuilder', () => {
        it('should return plain data with CEL integers as numbers', () => {
            const builder = compileCelBuilder('{"type": "result", "result": {"qty": size(args), "codes": [1, 2], "label": error.name}}')

            expect(builder.evaluate(variables)).toStrictEqual({ type: 'result', result: { qty: 1, codes: [1, 2], label: 'HttpError' } })
        })

        it('should reject integers outside the safe range', () => {
            expect(() => compileCelBuilder('{"big": 9007199254740993}').evaluate(variables)).toThrow(CelExpressionError)
        })
    })
})
