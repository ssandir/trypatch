import type { CelBuilderVariables, CelCallVariables, CompiledCelExpression } from '../cel'
import type { InvestigationOutcome, OutcomePayloadSchemas, OutcomeSchema } from '../outcomeSchema'
import type { InvestigationToolset } from '../providers/languageModel/investigationToolset'
import type { BuilderSource, ExpressionStepSource, ToolCallStepSource } from './builderSchema'

type CompiledBuilderExpression = CompiledCelExpression<unknown, CelBuilderVariables>

export type BuilderStep
    = | Omit<ExpressionStepSource, 'expression'> & { expression: CompiledBuilderExpression }
        | Omit<ToolCallStepSource, 'inputExpression'> & { inputExpression: CompiledBuilderExpression }

/** A compiled builder: its steps run in order, then `outcomeExpression` builds the outcome from the call and their results. */
export type OutcomeBuilder = {
    /** What the model wrote, for prompts and the store. */
    source: BuilderSource
    steps: BuilderStep[]
    outcomeExpression: CompiledBuilderExpression
}

export type BuiltOutcome = {
    outcome: InvestigationOutcome
    /** Each step's result by step name. */
    stepResults: Record<string, unknown>
}

/** What running a builder needs from a call: its data, the schemas its outcome must fit, and the tools its steps call. */
export type OutcomeCheckContext = {
    celVariables: CelCallVariables
    outcomeEnvelopeSchema: OutcomeSchema
    /** The method's own schemas, so memory can reject a builder whose payload doesn't fit before reusing it. */
    payloadSchemas: OutcomePayloadSchemas
    /** Runs builders' tool steps; only `callByName`, so memory doesn't depend on the toolset's tool context type. */
    toolset: Pick<InvestigationToolset, 'callByName'>
}
