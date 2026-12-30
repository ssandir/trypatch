import {
    TrypatchCannotDetermineError,
    TrypatchNoApplicableOutcomeError,
    TrypatchUncertainResultError,
} from '../../errors'
import type { Schema, SchemaInfer } from '../../schema/types'
import type { CustomErrorDefinition, ResolvedOutcome, ResultTool } from '../../types'
import { parseOutcomePayload, type InvestigationOutcome, type SourcedOutcome } from './outcomeSchema'
import { callTool } from './tools/tool'

type OutcomeApplicationContext<S extends Schema, C> = {
    resultSchema: S | undefined
    customErrors: CustomErrorDefinition[] | undefined
    resultTools: ResultTool<S, C>[] | undefined
    toolContext: C | undefined
    signal: AbortSignal | undefined
}

async function applyOutcome<S extends Schema, C> (
    outcome: InvestigationOutcome,
    { resultSchema, customErrors, resultTools, toolContext, signal }: OutcomeApplicationContext<S, C>,
): Promise<SchemaInfer<S>> {
    const payload = parseOutcomePayload(outcome, { resultSchema, customErrors, resultTools })
    switch (payload.type) {
        case 'error':
            throw new payload.definition.errorConstructor(payload.parameter)
        case 'resultTool':
            return await callTool(payload.tool, payload.rawInput, toolContext, { signal })
        case 'result':
            return payload.result
        case 'cannotDetermine':
            throw new TrypatchCannotDetermineError(payload.reason)
        case 'uncertain':
            throw new TrypatchUncertainResultError(payload.reason)
        case 'noApplicableOutcome':
            throw new TrypatchNoApplicableOutcomeError(payload.reason)
    }
}

/**
 * Applies an outcome with the method's schemas, result tools and custom errors. Rejects only with the abort reason once
 * the call's signal aborted, so onAiInvestigationEnd otherwise sees the explanation alongside whatever error the outcome ends with.
 */
export async function resolveOutcome<S extends Schema, C> (
    { outcome, source }: SourcedOutcome,
    outcomeApplicationContext: OutcomeApplicationContext<S, C>,
): Promise<ResolvedOutcome<SchemaInfer<S>>> {
    outcomeApplicationContext.signal?.throwIfAborted()
    let resolved: ResolvedOutcome<SchemaInfer<S>>
    try {
        resolved = { type: 'result', result: await applyOutcome(outcome, outcomeApplicationContext), explanation: outcome.explanation, source }
    } catch (error) {
        resolved = {
            type: 'error',
            error: error instanceof Error ? error : new Error(String(error), { cause: error }),
            explanation: outcome.explanation,
            source,
        }
    }
    // The method has already settled once the call aborted, so nothing may act on this outcome.
    outcomeApplicationContext.signal?.throwIfAborted()
    return resolved
}
