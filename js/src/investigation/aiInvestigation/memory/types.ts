import type { ResolvedOutcome } from '../../../types'
import type { InvestigationOutcome, OutcomeSchema, SourcedOutcome } from '../outcomeSchema'
import type { ConversationRunner } from '../providers/languageModel/conversationRunner'
import type { OutcomeCheckContext } from '../outcomeBuilder'
import type { MemoryEntry } from './entries'

/**
 * Where {@link AiInvestigationOptions.memory} keeps what it learned: a `Keyv` instance works as is, or wrap Redis,
 * DynamoDB, S3 or similar. Memory reads and rewrites one string value per namespace, so concurrent writers may overwrite
 * each other's changes; memory relearns or reconfirms what's lost.
 * @group Options
 */
export type InvestigationMemoryStore = {
    /** Resolves with the value last set for `key`, or `undefined` if there is none. */
    get: (key: string) => Promise<string | undefined>
    /** Stores `value` under `key`, replacing what was there; any resolved value is ignored, so Keyv's `boolean` fits. */
    set: (key: string, value: string) => Promise<unknown>
}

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

export type MemoryOptionsWithDefaults = Required<InvestigationMemoryOptions>

/** A failed call and what memory needs to resolve its outcome: the call's data, the investigation prompt and schemas, model conversations and outcome resolution. */
export type OutcomeRequest<Result = unknown> = OutcomeCheckContext & {
    /** The investigation prompt, which memory extends with its own instructions. */
    userPrompt: string
    outcomeSchema: OutcomeSchema
    conversationRunner: Pick<ConversationRunner, 'run'>
    /** The call's signal, so a builder that fails because the call aborted doesn't count against its entry. */
    signal: AbortSignal | undefined
    /** Applies the outcome memory settled on; rejects only with the abort reason. */
    resolveOutcome: (sourcedOutcome: SourcedOutcome) => Promise<ResolvedOutcome<Result>>
}

export type LearnedOutcome = {
    outcome: InvestigationOutcome
    /** `undefined` when the model declined to remember the failure or its expressions kept failing their check. */
    expressions: Pick<MemoryEntry, 'matcher' | 'builder'> | undefined
}

export type AdjustedExpressions = Pick<MemoryEntry, 'matcher' | 'builder'> & {
    acceptsCurrentCall: boolean
}
