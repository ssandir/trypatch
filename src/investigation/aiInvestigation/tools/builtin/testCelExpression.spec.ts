import { CelExpressionError, type CelCallVariables } from '../../cel'
import { callTool } from '../tool'
import { createTestCelExpressionTool } from './testCelExpression'

describe('test_cel_expression tool', () => {
    const callVariables: CelCallVariables = {
        error: { name: 'HttpError', message: 'Too many requests', status: 429 },
        args: [{ qty: 3 }],
        methodName: 'getQuote',
        methodMetadata: { static: false, private: false },
        timing: { startedAt: new Date('2026-11-30T10:00:00Z'), durationMs: 40 },
    }

    async function test (kind: 'matcher' | 'builder', expression: string): Promise<string> {
        return await callTool(createTestCelExpressionTool(callVariables), { kind, expression }, undefined, { signal: undefined })
    }

    it('evaluates a matcher or builder against the current call', async () => {
        await expect(test('matcher', 'error.status == 429')).resolves.toBe('true')
        await expect(test('builder', '{"type": "result", "result": {"price": args[0].qty * 2.0}}')).resolves.toBe('{ type: \'result\', result: { price: 6 } }')
    })

    it('fails with the error the model has to fix', async () => {
        await expect(test('matcher', 'error.message')).rejects.toThrow(new CelExpressionError('CEL matcher must return a bool, but returned string'))
    })
})
