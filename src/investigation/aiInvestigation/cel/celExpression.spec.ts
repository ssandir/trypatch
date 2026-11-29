import { CelExpressionError } from './CelExpressionError'
import { compileCelBuilder, compileCelMatcher } from './celExpression'

const input = {
    error: { name: 'HttpError', message: 'Rate limit exceeded', status: 429 },
    args: [{ productId: 'p-1', qty: 3 }],
}

describe('celExpression', () => {
    describe('compileCelMatcher', () => {
        it('should evaluate to the matcher result for the input', () => {
            const matcher = compileCelMatcher('input.error.status == 429 && input.args[0].productId == "p-1"')

            expect(matcher.evaluate(input)).toBe(true)
            expect(matcher.evaluate({ ...input, error: { ...input.error, status: 500 } })).toBe(false)
        })

        it.each([
            ['invalid syntax', 'input.error.status === 429', /^Invalid CEL expression: /],
            ['a non-bool type', '"always"', 'CEL expression must return bool or dyn, but returns string'],
            ['an expression past the size limit', Array.from({ length: 300 }, (_, index) => `input.error.status == ${index}`).join(' || '), /maxAstNodes/],
        ])('should reject %s at compile time', (_label, source, message) => {
            expect(() => compileCelMatcher(source)).toThrow(message)
        })

        it('should reject a dyn result that turns out not to be a bool', () => {
            expect(() => compileCelMatcher('input.error.message').evaluate(input)).toThrow('CEL matcher must return a bool, but returned string')
        })

        it('should wrap evaluation failures with the library message', () => {
            expect(() => compileCelMatcher('input.error.code == "E1"').evaluate(input)).toThrow(/^CEL evaluation failed: No such key: code/)
        })
    })

    describe('compileCelBuilder', () => {
        it('should return plain data with CEL integers as numbers', () => {
            const builder = compileCelBuilder('{"type": "result", "result": {"qty": size(input.args), "codes": [1, 2], "label": input.error.name}}')

            expect(builder.evaluate(input)).toStrictEqual({ type: 'result', result: { qty: 1, codes: [1, 2], label: 'HttpError' } })
        })

        it('should reject integers outside the safe range', () => {
            expect(() => compileCelBuilder('{"big": 9007199254740993}').evaluate(input)).toThrow(CelExpressionError)
        })
    })
})
