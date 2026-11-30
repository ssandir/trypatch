import { randomUUID } from 'node:crypto'
import type { Logger } from '../../../../logger'
import type { CelCallVariables } from '../../cel'
import { findMatchingEntry } from './entryMatching'
import type { MemoryEntry, MemoryStore } from './types'

// One more would mean the matcher keeps catching unrelated failures, so the entry is dropped instead.
const MAX_NON_MATCHING_CALLS = 5

/** One decorated method's remembered failures, and the only writer of their store; each method applies one rule. */
export class MemoryEntries {
    constructor (
        private readonly store: MemoryStore,
        private readonly logger: Logger,
    ) {}

    async find (celVariables: CelCallVariables): Promise<MemoryEntry | undefined> {
        return findMatchingEntry(await this.store.list(), celVariables)
    }

    /** Stores a newly learned entry with one confirmation, unless an entry already matches its first call. */
    async remember (expressions: Pick<MemoryEntry, 'matcher' | 'builder'>, explanation: string, firstCall: CelCallVariables): Promise<void> {
        // Concurrent misses can learn the same failure; the entry stored first wins.
        if (await this.find(firstCall)) {
            return
        }
        await this.store.add({ id: randomUUID(), ...expressions, confirmations: 1, explanation, firstCall, nonMatchingCalls: [] })
    }

    async recordConfirmation (entry: MemoryEntry): Promise<void> {
        await this.store.incrementConfirmations(entry.id)
    }

    /**
     * Replaces the expressions and starts the count over, since they haven't been confirmed yet. A `nonMatchingCall` the
     * old matcher wrongly accepted is kept for later checks; past the limit of those, the entry is forgotten instead.
     */
    async adjust (
        entry: MemoryEntry,
        expressions: Pick<MemoryEntry, 'matcher' | 'builder'>,
        nonMatchingCall: CelCallVariables | undefined,
    ): Promise<void> {
        if (nonMatchingCall && entry.nonMatchingCalls.length >= MAX_NON_MATCHING_CALLS) {
            this.logger.info(`Forgetting a remembered failure whose matcher wrongly accepted more than ${MAX_NON_MATCHING_CALLS} calls`)
            await this.forget(entry)
            return
        }
        await this.store.update(entry.id, {
            matcher: expressions.matcher,
            builder: expressions.builder,
            confirmations: 1,
            nonMatchingCalls: nonMatchingCall ? [...entry.nonMatchingCalls, nonMatchingCall] : entry.nonMatchingCalls,
        })
    }

    async forget (entry: MemoryEntry): Promise<void> {
        await this.store.remove(entry.id)
    }
}
