import type { CelCallVariables, CompiledCelExpression } from '../../cel'
import type { OutcomeBuilder } from '../../outcomeBuilder'

export type MemoryEntry = {
    id: string
    matcher: CompiledCelExpression<boolean>
    builder: OutcomeBuilder
    /** Investigations that agreed with the builder, the learning one included. */
    confirmations: number
    /** From the investigation that learned the entry; outcomes from memory reuse it. */
    explanation: string
    firstCall: CelCallVariables
    /** Calls the matcher accepted but a confirmation found failing differently; every adjusted matcher must reject them. */
    nonMatchingCalls: CelCallVariables[]
    /** Kept when the entry is adjusted. */
    rememberedAt: Date
    /** When a call last used the entry's outcome without its result tool failing; updated at most once a minute. */
    lastMatchedAt: Date
}

/** Where an entry failed: its builder for a call, or the result tool its outcome picked. */
export type EntryFailure = { type: 'builderFailed', message: string } | { type: 'resultToolFailed', toolName: string, message: string }

/** An entry whose builder or result tool failed: it no longer gives outcomes, but turns for calls its matcher accepts are shown it, so the model doesn't repeat the mistake. */
export type FailedEntry = Pick<MemoryEntry, 'id' | 'matcher' | 'builder' | 'explanation' | 'firstCall'> & {
    failedCall: CelCallVariables
    failedAt: Date
    failure: EntryFailure
}

/** A namespace's entries: those that give outcomes, and the failed ones. */
export type NamespaceEntries = {
    entries: MemoryEntry[]
    failedEntries: FailedEntry[]
}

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
