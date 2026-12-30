import { z } from 'zod/v4'
import { compileCelBuilder, compileCelMatcher, type CelCallVariables } from '../../cel'
import { formatForLLM } from '../../prompt/formatForLLM'
import { defineTool } from '../tool'
import { BUILTIN_TOOL_NAME_PREFIX } from './constants'

export const TEST_CEL_EXPRESSION_TOOL_NAME = `${BUILTIN_TOOL_NAME_PREFIX}test_cel_expression`

const stepResultsSchema = z.record(z.string(), z.unknown())

function parseSampleStepResults (sampleStepResults: string | undefined): Record<string, unknown> {
    if (sampleStepResults === undefined) {
        return {}
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(sampleStepResults)
    } catch (error) {
        throw new Error(`sampleStepResults is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    const stepResults = stepResultsSchema.safeParse(parsed)
    if (!stepResults.success) {
        throw new Error('sampleStepResults must be a JSON object of step results by step name.')
    }
    return stepResults.data
}

// A CelExpressionError reaches the model as the tool's failure, and its message is written for the model.
export function createTestCelExpressionTool (celVariables: CelCallVariables) {
    return defineTool({
        name: TEST_CEL_EXPRESSION_TOOL_NAME,
        description: 'Compiles a memory matcher or builder expression and evaluates it against the current call, so you can check it before answering. Fails with the error to fix.',
        parameters: z.object({
            kind: z.enum(['matcher', 'builder']),
            expression: z.string().describe('The CEL expression to test.'),
            // JSON text rather than an object parameter, since providers that enforce strict tool schemas reject free-form objects.
            sampleStepResults: z.string().optional().describe('Builders only: a JSON object of sample results of earlier steps by step name, which the expression reads as `steps`. Defaults to no steps.'),
        }),
        execute: ({ kind, expression, sampleStepResults }): string => {
            const result = kind === 'matcher'
                ? compileCelMatcher(expression).evaluate(celVariables)
                : compileCelBuilder(expression).evaluate({ ...celVariables, steps: parseSampleStepResults(sampleStepResults) })
            return formatForLLM(result)
        },
    })
}
