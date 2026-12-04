import type { CelBuilderVariables, CelCallVariables, CompiledCelExpression } from '../../cel'

export type MemoryEntry = {
    id: string
    matcher: CompiledCelExpression<boolean>
    builder: CompiledCelExpression<unknown, CelBuilderVariables>
    /** Investigations that agreed with the builder, the learning one included. */
    confirmations: number
    /** From the investigation that learned the entry; outcomes from memory reuse it. */
    explanation: string
    firstCall: CelCallVariables
    /** Calls the matcher accepted but a confirmation found failing differently; every adjusted matcher must reject them. */
    nonMatchingCalls: CelCallVariables[]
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
