import { z } from 'zod/v4'
import { compileCelBuilder, compileCelMatcher, type CelCallVariables } from '../../cel'
import { formatForLLM } from '../../prompt/formatForLLM'
import { defineTool } from '../tool'
import { BUILTIN_TOOL_NAME_PREFIX } from './constants'

export const TEST_CEL_EXPRESSION_TOOL_NAME = `${BUILTIN_TOOL_NAME_PREFIX}test_cel_expression`

// A CelExpressionError reaches the model as the tool's failure, and its message is written for the model.
export function createTestCelExpressionTool (callVariables: CelCallVariables) {
    return defineTool({
        name: TEST_CEL_EXPRESSION_TOOL_NAME,
        description: 'Compiles a memory matcher or builder and evaluates it against the current call, so you can check it before answering. Fails with the error to fix.',
        parameters: z.object({
            kind: z.enum(['matcher', 'builder']),
            expression: z.string().describe('The CEL expression to test.'),
        }),
        execute: ({ kind, expression }): string => {
            const compiled = kind === 'matcher' ? compileCelMatcher(expression) : compileCelBuilder(expression)
            return formatForLLM(compiled.evaluate(callVariables))
        },
    })
}
