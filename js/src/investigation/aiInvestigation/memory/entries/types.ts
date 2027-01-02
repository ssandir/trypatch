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
