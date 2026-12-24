import { isDeepStrictEqual } from 'node:util'
import { CelExpressionError, compileCelMatcher } from '../cel'
import type { InvestigationOutcome } from '../outcomeSchema'
import { compileBuilder, evaluateBuilder, hasToolCallSteps, runBuilder, type BuilderSource, type OutcomeCheckContext } from '../outcomeBuilder'
import type { LearnedExpressions } from './memorySchema'
import type { MemoryEntry } from './entries'
import type { AdjustedExpressions } from './types'

/**
 * Compiles a learned pair; throws {@link CelExpressionError} unless the matcher accepts the call and the builder
 * reproduces its outcome. A builder with tool steps is only compiled, since checking it would run the tools.
 */
export async function compileLearnedExpressions (
    expressions: LearnedExpressions,
    outcome: InvestigationOutcome,
    outcomeCheckContext: OutcomeCheckContext,
): Promise<Pick<MemoryEntry, 'matcher' | 'builder'>> {
    const matcher = compileCelMatcher(expressions.matcher)
    const builder = compileBuilder(expressions.builder)
    if (!matcher.evaluate(outcomeCheckContext.celVariables)) {
        throw new CelExpressionError('The matcher returns false for the current call; it must be true for it.')
    }
    if (hasToolCallSteps(builder)) {
        return { matcher, builder }
    }
    const built = await runBuilder(builder, outcome.explanation, outcomeCheckContext)
    if (!isDeepStrictEqual(built.outcome, outcome)) {
        throw new CelExpressionError(`The builder doesn't reproduce your outcome for the current call; it returned ${JSON.stringify(built.outcome)}.`)
    }
    return { matcher, builder }
}

/**
 * Compiles a matcher or builder replacement, keeping whichever is `null`; throws {@link CelExpressionError} unless the
 * result accepts the first remembered call with its outcome unchanged and rejects every non-matching call. The outcome
 * check is skipped when either builder has tool steps, since it would run the tools.
 */
export async function compileAdjustedExpressions (
    sources: { matcher: string | null, builder: BuilderSource | null },
    entry: MemoryEntry,
    outcomeCheckContext: OutcomeCheckContext,
): Promise<AdjustedExpressions> {
    if (sources.matcher === null && sources.builder === null) {
        throw new CelExpressionError('An adjustment must replace the matcher, the builder or both.')
    }
    const matcher = sources.matcher === null ? entry.matcher : compileCelMatcher(sources.matcher)
    const builder = sources.builder === null ? entry.builder : compileBuilder(sources.builder)
    if (!matcher.evaluate(entry.firstCall)) {
        throw new CelExpressionError('The adjusted matcher returns false for the first remembered call; it must be true for it.')
    }
    const stillMatchedIndex = entry.nonMatchingCalls.findIndex(nonMatchingCall => matcher.evaluate(nonMatchingCall))
    if (stillMatchedIndex !== -1) {
        throw new CelExpressionError(`The adjusted matcher returns true for call ${stillMatchedIndex + 1} the matcher must not match; it must be false for it.`)
    }
    if (!hasToolCallSteps(builder) && !hasToolCallSteps(entry.builder)) {
        const adjustedFirstOutcome = await evaluateBuilder(builder, entry.firstCall, outcomeCheckContext.toolset)
        const rememberedFirstOutcome = await evaluateBuilder(entry.builder, entry.firstCall, outcomeCheckContext.toolset)
        if (!isDeepStrictEqual(adjustedFirstOutcome.result, rememberedFirstOutcome.result)) {
            throw new CelExpressionError('The adjusted builder changes the outcome for the first remembered call; it must keep it.')
        }
    }
    return { matcher, builder, acceptsCurrentCall: matcher.evaluate(outcomeCheckContext.celVariables) }
}
