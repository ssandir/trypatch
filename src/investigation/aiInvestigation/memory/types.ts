import type { ResolvedOutcome } from '../../../types'
import type { CelCallVariables } from '../cel'
import type { InvestigationOutcome, OutcomePayloadSchemas, OutcomeSchema, SourcedOutcome } from '../outcomeSchema'
import type { ConversationRunner } from '../providers/languageModel/conversationRunner'
import type { InvestigationMemoryStore, MemoryEntry } from './entries'

/**
 * How {@link AiInvestigationOptions.memory} reuses outcomes.
 * @group Options
 */
export type InvestigationMemoryOptions = {
    /**
     * How many investigations must agree on a remembered outcome, the one that learned it included, before matching calls
     * get it without a provider call. `1` trusts it right away.
     * @defaultValue `3`
     */
    confirmationsRequired?: number
    /**
     * More turns to give the model when the matcher or builder it wrote fails its check; past them, the failure isn't
     * remembered.
     * @defaultValue `1`
     */
    expressionRetries?: number
    /**
     * How many calls a remembered matcher may wrongly accept, each found by a confirmation and kept out by adjusting it,
     * before the entry is forgotten instead.
     * @defaultValue `5`
     */
    maxNonMatchingCalls?: number
    /** Shares memory across processes or keeps it across restarts; each decorated method otherwise keeps its own in this process. */
    store?: InvestigationMemoryStore
    /** Required with {@link store}: the key part that keeps this method's memory apart from others in the same store. */
    namespace?: string
}

/** {@link InvestigationMemoryOptions} with every default filled in. */
export type ResolvedMemoryOptions = Required<InvestigationMemoryOptions>

/** A failed call and what memory needs to resolve its outcome: the call's data, the investigation prompt and schemas, model conversations and outcome resolution. */
export type OutcomeRequest<Result = unknown> = {
    celVariables: CelCallVariables
    /** The investigation prompt, which memory extends with its own instructions. */
    userPrompt: string
    outcomeSchema: OutcomeSchema
    outcomeEnvelopeSchema: OutcomeSchema
    /** The method's own schemas, so memory can reject a builder whose payload doesn't fit before reusing it. */
    payloadSchemas: OutcomePayloadSchemas
    /** Only `run`, so memory doesn't depend on the tool context type the runner carries. */
    conversationRunner: Pick<ConversationRunner<unknown>, 'run'>
    /** Applies the outcome memory settled on; rejects only with the abort reason. */
    resolveOutcome: (sourcedOutcome: SourcedOutcome) => Promise<ResolvedOutcome<Result>>
}

/** What the expression checks need from a call to validate a builder's outcome. */
export type OutcomeCheckContext = Pick<OutcomeRequest, 'celVariables' | 'outcomeEnvelopeSchema' | 'payloadSchemas'>

export type LearningResult = {
    outcome: InvestigationOutcome
    /** `undefined` when the model declined to remember the failure or its expressions kept failing their check. */
    expressions: Pick<MemoryEntry, 'matcher' | 'builder'> | undefined
}

export type AdjustedExpressions = Pick<MemoryEntry, 'matcher' | 'builder'> & {
    /** Whether the adjusted matcher still accepts the current call, which then gets the adjusted builder's outcome. */
    matchesCall: boolean
}
