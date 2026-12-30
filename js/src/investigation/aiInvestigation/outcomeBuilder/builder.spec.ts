import { CelExpressionError, type CelCallVariables } from '../cel'
import { TEST_CEL_EXPRESSION_TOOL_NAME } from '../tools/builtin'
import { compileBuilder, evaluateBuilder, ToolStepError } from './builder'
import type { BuilderSource } from './builderSchema'

describe('builder', () => {
    const call: CelCallVariables = {
        error: { name: 'HttpError', message: 'Too many requests', status: 429, body: '{"retryAfterMs": 20}' },
        args: [{ region: 'eu', qty: 3 }],
        methodName: 'getQuote',
        methodMetadata: { static: false, private: false },
        timing: { startedAt: new Date('2026-11-30T10:00:00Z'), durationMs: 40 },
    }
    const callByName = jest.fn<Promise<unknown>, [string, unknown]>()

    afterEach(() => {
        jest.clearAllMocks()
    })

    describe('compileBuilder', () => {
        function builderWithStepNamed (name: string, toolName = 'wait'): BuilderSource {
            return { steps: [{ type: 'toolCall', name, toolName, inputExpression: '{}' }], outcomeExpression: '{}' }
        }

        it.each([
            ['a step name that isn\'t an identifier', builderWithStepNamed('retry-after'), 'Step name "retry-after" must be an identifier'],
            ['a step name used twice', { steps: [...builderWithStepNamed('wait').steps, ...builderWithStepNamed('wait').steps], outcomeExpression: '{}' }, 'Step name "wait" is used twice'],
            ['a step calling the test tool', builderWithStepNamed('check', TEST_CEL_EXPRESSION_TOOL_NAME), `Step "check" can't call ${TEST_CEL_EXPRESSION_TOOL_NAME}`],
            ['a step expression that doesn\'t compile', { steps: [{ type: 'expression', name: 'delay', expression: 'error.' }], outcomeExpression: '{}' }, /^Step "delay": Invalid CEL expression/],
        ] satisfies [string, BuilderSource, string | RegExp][])('should reject %s', (_label, source, message) => {
            expect(() => compileBuilder(source)).toThrow(CelExpressionError)
            expect(() => compileBuilder(source)).toThrow(message)
        })
    })

    describe('evaluateBuilder', () => {
        it('should run the steps in order, each reading the call and earlier results as CEL values', async () => {
            callByName.mockImplementation(toolName => Promise.resolve(toolName === 'list_regions' ? new Set(['eu', 'us']) : 'waited'))
            const builder = compileBuilder({
                steps: [
                    { type: 'expression', name: 'delay', expression: 'parseJson(error.body).retryAfterMs' },
                    { type: 'toolCall', name: 'waited', toolName: 'wait', inputExpression: '{"ms": steps.delay}' },
                    { type: 'toolCall', name: 'regions', toolName: 'list_regions', inputExpression: '{}' },
                ],
                outcomeExpression: '{"type": "result", "result": {"price": args[0].region in steps.regions ? args[0].qty * 2.0 : 0.0}}',
            })

            const { result, stepResults } = await evaluateBuilder(builder, call, { callByName })

            expect(callByName.mock.calls).toEqual([['wait', { ms: 20 }], ['list_regions', {}]])
            expect(stepResults).toEqual({ delay: 20, waited: 'waited', regions: ['eu', 'us'] })
            expect(result).toEqual({ type: 'result', result: { price: 6 } })
        })

        it('should name the step whose tool fails', async () => {
            callByName.mockRejectedValue(new Error('timed out'))
            const builder = compileBuilder({ steps: [{ type: 'toolCall', name: 'waited', toolName: 'wait', inputExpression: '{}' }], outcomeExpression: '{}' })

            const evaluation = evaluateBuilder(builder, call, { callByName })

            await expect(evaluation).rejects.toBeInstanceOf(ToolStepError)
            await expect(evaluation).rejects.toThrow('Step "waited" calling wait failed: timed out')
        })

        it('should name the step whose expression fails', async () => {
            const builder = compileBuilder({ steps: [{ type: 'expression', name: 'coupon', expression: 'args[0].coupon' }], outcomeExpression: '{}' })

            await expect(evaluateBuilder(builder, call, { callByName })).rejects.toThrow(/^Step "coupon": CEL evaluation failed/)
        })
    })
})
