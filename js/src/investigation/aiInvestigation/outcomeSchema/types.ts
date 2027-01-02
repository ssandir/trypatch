import type { Schema, SchemaInfer } from '../../../schema/types'
import type { CustomErrorDefinition, OutcomeSource, ResultTool } from '../../../types'

type OutcomeWithoutResult = {
    type: 'cannotDetermine' | 'uncertain' | 'noApplicableOutcome'
    explanation: string
    reason: string
}

/** What the AI answered, as the core passes it on. Its payload isn't checked with the consumer's schemas yet. */
export type InvestigationOutcome
    = | { type: 'error', explanation: string, error: string, errorSchema: unknown }
        | { type: 'resultTool', explanation: string, toolName: string, input: Record<string, unknown> }
        /** Without a `resultSchema`, `result` is a string of JSON. */
        | { type: 'result', explanation: string, result: unknown }
        | OutcomeWithoutResult

export type SourcedOutcome = {
    outcome: InvestigationOutcome
    source: OutcomeSource
}

/** The method's own schemas an outcome's payload must fit; a result tool only needs its name and parameters for that. */
export type OutcomePayloadSchemas<S extends Schema = Schema, ResultToolLike extends Pick<ResultTool, 'name' | 'parameters'> = Pick<ResultTool, 'name' | 'parameters'>> = {
    resultSchema?: S | undefined
    customErrors?: CustomErrorDefinition[] | undefined
    resultTools?: ResultToolLike[] | undefined
}

/** An outcome with its payload parsed by {@link OutcomePayloadSchemas}; a result tool's input is kept raw since `callTool` parses it. */
export type ParsedOutcomePayload<S extends Schema, ResultToolLike>
    = | { type: 'error', definition: CustomErrorDefinition, parameter: unknown }
        | { type: 'resultTool', tool: ResultToolLike, rawInput: unknown }
        | { type: 'result', result: SchemaInfer<S> }
        | OutcomeWithoutResult
