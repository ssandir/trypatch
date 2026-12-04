import { CelExpressionError } from './CelExpressionError'
import { compileCelBuilder, compileCelMatcher } from './celExpression'
import type { CelBuilderVariables, CelCallVariables } from './types'

const variables: CelCallVariables = {
    error: { name: 'HttpError', message: 'Rate limit exceeded', status: 429, body: '{"code": "E1", "retryInSeconds": 3}' },
    args: [{ productId: 'p-1', qty: 3 }],
    methodName: 'getQuote',
    methodMetadata: { className: 'PricingService', static: false, private: false },
    timing: { startedAt: new Date('2026-11-30T10:00:00Z'), durationMs: 1200 },
}
const builderVariables: CelBuilderVariables = { ...variables, steps: { quote: { price: 10 } } }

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
            ['step results, which only builders see', 'size(steps) > 0', /^Invalid CEL expression: .*steps/],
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

            expect(builder.evaluate(builderVariables)).toStrictEqual({ type: 'result', result: { qty: 1, codes: [1, 2], label: 'HttpError' } })
        })

        it('should read the results of earlier steps through steps', () => {
            expect(compileCelBuilder('{"price": steps.quote.price * 2.0}').evaluate(builderVariables)).toStrictEqual({ price: 20 })
        })

        it('should reject integers outside the safe range', () => {
            expect(() => compileCelBuilder('{"big": 9007199254740993}').evaluate(builderVariables)).toThrow(CelExpressionError)
        })
    })

    describe('parseJson', () => {
        it('should turn JSON text into data in matchers and builders', () => {
            expect(compileCelMatcher('parseJson(error.body).code == "E1"').evaluate(variables)).toBe(true)
            expect(compileCelBuilder('parseJson(error.body).retryInSeconds * 1000.0').evaluate(builderVariables)).toBe(3000)
        })

        it('should fail evaluation on text that isn\'t JSON', () => {
            expect(() => compileCelMatcher('parseJson(error.message).code == "E1"').evaluate(variables)).toThrow(/^CEL evaluation failed: /)
        })
    })
})
