import type { Schema, SchemaInfer } from '../../../schema/types'
import type { CustomErrorDefinition, ResultTool } from '../../../types'
import type {
    InvestigationCannotDetermineOutcome,
    InvestigationNoApplicableOutcome,
    InvestigationUncertainOutcome,
} from './outcomeVariants'

export type { InvestigationCannotDetermineOutcome, InvestigationNoApplicableOutcome, InvestigationUncertainOutcome }

export type OutcomeSchemaOptions<C> = {
    resultSchema?: Schema
    customErrors?: CustomErrorDefinition[] | undefined
    resultTools?: ResultTool<Schema, C>[] | undefined
    allowDirectResultCreation?: boolean | undefined
    allowCannotDetermine?: boolean | undefined
    allowUncertainResult?: boolean | undefined
    allowNoApplicableOutcome?: boolean | undefined
}

export type InvestigationErrorOutcome = {
    type: 'error'
    explanation: string
    error: string
    errorSchema: unknown
}

export type InvestigationResultToolOutcome = {
    type: 'resultTool'
    explanation: string
    toolName: string
    input: unknown
}

export type InvestigationExplicitResultOutcome = {
    type: 'result'
    explanation: string
    /** Not parsed with `resultSchema` yet; a JSON-encoded string when there is none. */
    result: unknown
}

/**
 * Discriminated union an investigation provider's structured output must match:
 * a thrown {@link CustomErrorDefinition}, a call into a {@link ResultTool}, an explicit
 * result matching `resultSchema`, or a report that no proper result is available (`cannotDetermine`,
 * `uncertain`, `noApplicableOutcome`). Each branch is only present in
 * {@link buildOutcomeSchema}'s output when the matching option is configured.
 */
export type InvestigationOutcome
    = | InvestigationErrorOutcome
        | InvestigationResultToolOutcome
        | InvestigationExplicitResultOutcome
        | InvestigationCannotDetermineOutcome
        | InvestigationUncertainOutcome
        | InvestigationNoApplicableOutcome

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
        | InvestigationCannotDetermineOutcome
        | InvestigationUncertainOutcome
        | InvestigationNoApplicableOutcome
