import type { CelCallVariables, CompiledCelExpression } from '../../cel'

export type MemoryEntry = {
    id: string
    matcher: CompiledCelExpression<boolean>
    builder: CompiledCelExpression<unknown>
    /** Investigations that agreed with the builder, the learning one included. */
    confirmations: number
    /** From the investigation that learned the entry; outcomes from memory reuse it. */
    explanation: string
    firstCall: CelCallVariables
    /** Calls the matcher accepted but a confirmation found failing differently; every adjusted matcher must reject them. */
    nonMatchingCalls: CelCallVariables[]
}

/** Async so a store shared across processes can replace the in-process one. */
export type MemoryStore = {
    list: () => Promise<MemoryEntry[]>
    add: (entry: MemoryEntry) => Promise<void>
    update: (id: string, changes: Partial<Omit<MemoryEntry, 'id'>>) => Promise<void>
    incrementConfirmations: (id: string) => Promise<void>
    remove: (id: string) => Promise<void>
}
