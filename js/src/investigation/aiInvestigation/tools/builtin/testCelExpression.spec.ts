import { CelExpressionError, type CelCallVariables } from '../../cel'
import { callTool } from '../tool'
import { createTestCelExpressionTool } from './testCelExpression'

describe('test_cel_expression tool', () => {
    const celVariables: CelCallVariables = {
        error: { name: 'HttpError', message: 'Too many requests', status: 429 },
        args: [{ qty: 3 }],
        methodName: 'getQuote',
        methodMetadata: { static: false, private: false },
        timing: { startedAt: new Date('2026-11-30T10:00:00Z'), durationMs: 40 },
    }

    async function test (kind: 'matcher' | 'builder', expression: string, sampleStepResults?: string): Promise<string> {
        const input = sampleStepResults === undefined ? { kind, expression } : { kind, expression, sampleStepResults }
        return await callTool(createTestCelExpressionTool(celVariables), input, undefined, { signal: undefined })
    }

    it('evaluates a matcher or builder against the current call', async () => {
        await expect(test('matcher', 'error.status == 429')).resolves.toBe('true')
        await expect(test('builder', '{"type": "result", "result": {"price": args[0].qty * 2.0}}')).resolves.toBe('{ type: \'result\', result: { price: 6 } }')
    })

    it('lets a builder expression read sample step results as steps', async () => {
        await expect(test('builder', 'steps.quote.price * args[0].qty', '{"quote": {"price": 2.5}}')).resolves.toBe('7.5')
        await expect(test('builder', 'size(steps)')).resolves.toBe('0')
    })

    it.each([
        ['isn\'t JSON', '{quote: 1}', /^sampleStepResults is not valid JSON: /],
        ['isn\'t an object', '[1, 2]', 'sampleStepResults must be a JSON object of step results by step name.'],
    ])('rejects sample step results that %s', async (_label, sampleStepResults, message) => {
        await expect(test('builder', 'size(steps)', sampleStepResults)).rejects.toThrow(message)
    })

    it('fails with the error the model has to fix', async () => {
        await expect(test('matcher', 'error.message')).rejects.toThrow(new CelExpressionError('CEL matcher must return a bool, but returned string'))
    })
})
