import type { OutcomeSource } from '../../../types'
import type { CelCallVariables } from '../cel'
import type { InvestigationOutcome, OutcomeSchema } from '../outcomeSchema'
import type { LanguageModelConversation } from '../providers/languageModel/conversation'
import type { MemoryEntry } from './entries'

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
}

/** {@link InvestigationMemoryOptions} with every default filled in. */
export type ResolvedMemoryOptions = Required<InvestigationMemoryOptions>

/** Opens a conversation behind the limiter, runs `talk` and closes it. */
export type ConversationRunner = <Result>(talk: (conversation: LanguageModelConversation) => Promise<Result>) => Promise<Result>

/** A failed call and what memory needs to work out its outcome: the call's data, the investigation prompt and schemas, and model conversations. */
export type OutcomeRequest = {
    celVariables: CelCallVariables
    /** The investigation prompt, which memory extends with its own instructions. */
    userPrompt: string
    outcomeSchema: OutcomeSchema
    outcomeEnvelopeSchema: OutcomeSchema
    /** Throws when the payload doesn't match the method's `resultSchema`, the result tool's `parameters` or the error's parameter schema. */
    validateOutcomePayload: (outcome: InvestigationOutcome) => void
    runConversation: ConversationRunner
}

/** What the expression checks need from a call to validate a builder's outcome. */
export type OutcomeCheckContext = Pick<OutcomeRequest, 'celVariables' | 'outcomeEnvelopeSchema' | 'validateOutcomePayload'>

/** An outcome and where it came from. */
export type SourcedOutcome = {
    outcome: InvestigationOutcome
    source: OutcomeSource
}

export type LearningResult = {
    outcome: InvestigationOutcome
    /** `undefined` when the model declined to remember the failure or its expressions kept failing their check. */
    expressions: Pick<MemoryEntry, 'matcher' | 'builder'> | undefined
}

export type AdjustedExpressions = Pick<MemoryEntry, 'matcher' | 'builder'> & {
    /** Whether the adjusted matcher still accepts the current call, which then gets the adjusted builder's outcome. */
    matchesCall: boolean
}
