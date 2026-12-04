import { isDeepStrictEqual } from 'node:util'
import { CelExpressionError, compileCelBuilder, compileCelMatcher, type CelBuilderVariables, type CelCallVariables, type CompiledCelExpression } from '../cel'
import { parseOutcomePayload, parseProviderOutcome, type InvestigationOutcome } from '../outcomeSchema'
import type { LearnedExpressions } from './memorySchema'
import type { MemoryEntry } from './entries'
import type { AdjustedExpressions, OutcomeCheckContext } from './types'

function messageFromThrownValue (thrown: unknown): string {
    return thrown instanceof Error ? thrown.message : String(thrown)
}

// A builder is a single expression, so no steps ran before it.
function withNoStepResults (celVariables: CelCallVariables): CelBuilderVariables {
    return { ...celVariables, steps: {} }
}

/**
 * Evaluates a builder for the call and validates the result as an outcome whose payload fits the method's schemas;
 * throws {@link CelExpressionError} when it doesn't.
 */
export function buildOutcome (builder: CompiledCelExpression<unknown, CelBuilderVariables>, explanation: string, outcomeCheckContext: OutcomeCheckContext): InvestigationOutcome {
    const built = builder.evaluate(withNoStepResults(outcomeCheckContext.celVariables))
    if (typeof built !== 'object' || built === null || Array.isArray(built)) {
        throw new CelExpressionError('The builder must return the outcome as a map, e.g. {"type": "result", "result": ...}.')
    }
    try {
        const outcome = parseProviderOutcome({ outcome: { ...built, explanation } }, outcomeCheckContext.outcomeEnvelopeSchema)
        parseOutcomePayload(outcome, outcomeCheckContext.payloadSchemas)
        return outcome
    } catch (error) {
        throw new CelExpressionError(`The builder's result is not a valid outcome: ${messageFromThrownValue(error)}`, { cause: error })
    }
}

/** Compiles a learned pair; throws {@link CelExpressionError} unless the matcher accepts the call and the builder reproduces its outcome. */
export function compileLearnedExpressions (
    expressions: LearnedExpressions,
    outcome: InvestigationOutcome,
    outcomeCheckContext: OutcomeCheckContext,
): Pick<MemoryEntry, 'matcher' | 'builder'> {
    const matcher = compileCelMatcher(expressions.matcher)
    const builder = compileCelBuilder(expressions.builder)
    if (!matcher.evaluate(outcomeCheckContext.celVariables)) {
        throw new CelExpressionError('The matcher returns false for the current call; it must be true for it.')
    }
    const built = buildOutcome(builder, outcome.explanation, outcomeCheckContext)
    if (!isDeepStrictEqual(built, outcome)) {
        throw new CelExpressionError(`The builder doesn't reproduce your outcome for the current call; it returned ${JSON.stringify(built)}.`)
    }
    return { matcher, builder }
}

/**
 * Compiles a matcher or builder replacement, keeping whichever is `null`; throws {@link CelExpressionError} unless the
 * result accepts the first remembered call with its outcome unchanged, rejects every non-matching call, and builds a
 * valid outcome for the current call if it still accepts it.
 */
export function compileAdjustedExpressions (
    sources: { matcher: string | null, builder: string | null },
    entry: MemoryEntry,
    outcomeCheckContext: OutcomeCheckContext,
): AdjustedExpressions {
    if (sources.matcher === null && sources.builder === null) {
        throw new CelExpressionError('An adjustment must replace the matcher, the builder or both.')
    }
    const matcher = sources.matcher === null ? entry.matcher : compileCelMatcher(sources.matcher)
    const builder = sources.builder === null ? entry.builder : compileCelBuilder(sources.builder)
    if (!matcher.evaluate(entry.firstCall)) {
        throw new CelExpressionError('The adjusted matcher returns false for the first remembered call; it must be true for it.')
    }
    const stillMatchedIndex = entry.nonMatchingCalls.findIndex(nonMatchingCall => matcher.evaluate(nonMatchingCall))
    if (stillMatchedIndex !== -1) {
        throw new CelExpressionError(`The adjusted matcher returns true for call ${stillMatchedIndex + 1} the matcher must not match; it must be false for it.`)
    }
    const firstCall = withNoStepResults(entry.firstCall)
    if (!isDeepStrictEqual(builder.evaluate(firstCall), entry.builder.evaluate(firstCall))) {
        throw new CelExpressionError('The adjusted builder changes the outcome for the first remembered call; it must keep it.')
    }
    const acceptsCurrentCall = matcher.evaluate(outcomeCheckContext.celVariables)
    if (acceptsCurrentCall) {
        buildOutcome(builder, entry.explanation, outcomeCheckContext)
    }
    return { matcher, builder, acceptsCurrentCall }
}
