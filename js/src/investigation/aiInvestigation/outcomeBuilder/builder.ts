import { convertToCelValue } from '../../../core/convertToCelValue'
import { CelExpressionError, compileCelBuilder, type CelBuilderVariables, type CelCallVariables, type CompiledCelExpression } from '../cel'
import { parseOutcomePayload, parseProviderOutcome } from '../outcomeSchema'
import { TEST_CEL_EXPRESSION_TOOL_NAME } from '../tools/builtin'
import type { BuilderSource } from './builderSchema'
import type { BuilderStep, BuiltOutcome, OutcomeBuilder, OutcomeCheckContext } from './types'

// Later expressions read a step's result as `steps.<name>`, which needs a plain identifier.
const STEP_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

function messageFromThrownValue (thrown: unknown): string {
    return thrown instanceof Error ? thrown.message : String(thrown)
}

/** A builder's tool step failed; unlike {@link CelExpressionError}, the expressions themselves may be fine. */
export class ToolStepError extends Error {
    constructor (message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'ToolStepError'
    }
}

function prefixCelErrorWithStepName<T> (stepName: string, run: () => T): T {
    try {
        return run()
    } catch (error) {
        if (error instanceof CelExpressionError) {
            throw new CelExpressionError(`Step "${stepName}": ${error.message}`, { cause: error })
        }
        throw error
    }
}

/**
 * Compiles every expression of a builder; throws {@link CelExpressionError} for an invalid or duplicate step name, a
 * step calling the test tool, or an expression that doesn't compile.
 */
export function compileBuilder (
    source: BuilderSource,
    compileExpression: (expression: string) => CompiledCelExpression<unknown, CelBuilderVariables> = compileCelBuilder,
): OutcomeBuilder {
    const seenStepNames = new Set<string>()
    const steps = source.steps.map((step): BuilderStep => {
        if (!STEP_NAME_PATTERN.test(step.name)) {
            throw new CelExpressionError(`Step name "${step.name}" must be an identifier: letters, digits and _, not starting with a digit.`)
        }
        if (seenStepNames.has(step.name)) {
            throw new CelExpressionError(`Step name "${step.name}" is used twice; every step needs its own name.`)
        }
        seenStepNames.add(step.name)
        if (step.type === 'expression') {
            return { type: 'expression', name: step.name, expression: prefixCelErrorWithStepName(step.name, () => compileExpression(step.expression)) }
        }
        if (step.toolName === TEST_CEL_EXPRESSION_TOOL_NAME) {
            throw new CelExpressionError(`Step "${step.name}" can't call ${TEST_CEL_EXPRESSION_TOOL_NAME}, which only exists while you write memory.`)
        }
        return { type: 'toolCall', name: step.name, toolName: step.toolName, inputExpression: prefixCelErrorWithStepName(step.name, () => compileExpression(step.inputExpression)) }
    })
    return { source, steps, outcomeExpression: compileExpression(source.outcomeExpression) }
}

/** Whether running the builder calls tools, so its outcome can't be checked without their effects. */
export function hasToolCallSteps (builder: OutcomeBuilder): boolean {
    return builder.steps.some(step => step.type === 'toolCall')
}

async function runStep (step: BuilderStep, variables: CelBuilderVariables, toolset: OutcomeCheckContext['toolset']): Promise<unknown> {
    if (step.type === 'expression') {
        return prefixCelErrorWithStepName(step.name, () => step.expression.evaluate(variables))
    }
    const input = prefixCelErrorWithStepName(step.name, () => step.inputExpression.evaluate(variables))
    try {
        return convertToCelValue(await toolset.callByName(step.toolName, input))
    } catch (error) {
        throw new ToolStepError(`Step "${step.name}" calling ${step.toolName} failed: ${messageFromThrownValue(error)}`, { cause: error })
    }
}

/**
 * Runs the steps in order, then the outcome expression, and returns its raw result with the step results; throws
 * {@link CelExpressionError} when an expression fails and {@link ToolStepError} when a tool does.
 */
export async function evaluateBuilder (
    builder: OutcomeBuilder,
    celVariables: CelCallVariables,
    toolset: OutcomeCheckContext['toolset'],
): Promise<{ result: unknown, stepResults: Record<string, unknown> }> {
    const stepResults: Record<string, unknown> = {}
    for (const step of builder.steps) {
        // Steps run one at a time, since each may read the results of the ones before it.
        stepResults[step.name] = await runStep(step, { ...celVariables, steps: stepResults }, toolset)
    }
    return { result: builder.outcomeExpression.evaluate({ ...celVariables, steps: stepResults }), stepResults }
}

/**
 * Runs the builder for the call and validates its result as an outcome whose payload fits the method's schemas; throws
 * {@link CelExpressionError} when it doesn't and {@link ToolStepError} when a tool step fails.
 */
export async function runBuilder (builder: OutcomeBuilder, explanation: string, outcomeCheckContext: OutcomeCheckContext): Promise<BuiltOutcome> {
    const { result, stepResults } = await evaluateBuilder(builder, outcomeCheckContext.celVariables, outcomeCheckContext.toolset)
    if (typeof result !== 'object' || result === null || Array.isArray(result)) {
        throw new CelExpressionError('The builder must return the outcome as a map, e.g. {"type": "result", "result": ...}.')
    }
    try {
        const outcome = parseProviderOutcome({ outcome: { ...result, explanation } }, outcomeCheckContext.outcomeEnvelopeSchema)
        parseOutcomePayload(outcome, outcomeCheckContext.payloadSchemas)
        return { outcome, stepResults }
    } catch (error) {
        throw new CelExpressionError(`The builder's result is not a valid outcome: ${messageFromThrownValue(error)}`, { cause: error })
    }
}
