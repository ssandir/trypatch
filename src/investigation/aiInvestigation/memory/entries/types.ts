import type { CelCallVariables, CompiledCelExpression } from '../../cel'
import type { OutcomeBuilder } from '../types'

/** A call whose use of the entry's outcome failed, kept so later confirmations can avoid the same mistake. */
export type FailedCall = {
    call: CelCallVariables
    failedAt: Date
    failure: { type: 'resultToolFailed', toolName: string, message: string }
}

export type MemoryEntry = {
    id: string
    matcher: CompiledCelExpression<boolean>
    builder: OutcomeBuilder
    /** Investigations that agreed with the builder since it was learned or adjusted, that one included; `0` once its outcome failed. */
    confirmations: number
    /** From the investigation that learned the entry; outcomes from memory reuse it. */
    explanation: string
    firstCall: CelCallVariables
    /** Calls the matcher accepted but a confirmation found failing differently; every adjusted matcher must reject them. */
    nonMatchingCalls: CelCallVariables[]
    /** The latest calls whose use of the outcome failed, oldest first. */
    failedCalls: FailedCall[]
    /** Kept when the entry is adjusted. */
    rememberedAt: Date
    /** When a call last used the entry's outcome without its result tool failing; updated at most once a minute. */
    lastMatchedAt: Date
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
