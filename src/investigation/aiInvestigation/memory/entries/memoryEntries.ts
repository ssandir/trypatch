import { randomUUID } from 'node:crypto'
import type { Logger } from '../../../../logger'
import type { CelCallVariables } from '../../cel'
import { findMatchingEntry } from './entryMatching'
import { CompiledExpressionCache, parseStoredEntries, stringifyStoredEntries } from './storedEntries'
import type { FailedCall, InvestigationMemoryStore, MemoryEntry } from './types'

const STORE_KEY_PREFIX = 'trypatch:memory:'

// Trusted reuses otherwise wrote the whole namespace on every matching call, widening the window for overwriting another process's change.
export const MATCH_RECORD_INTERVAL_MS = 60_000
// Older failures add prompt length and stored calls without telling the model much more than the latest ones.
export const FAILED_CALLS_KEPT = 3

function replaceEntry (entries: MemoryEntry[], replacement: MemoryEntry): MemoryEntry[] {
    return entries.map(entry => entry.id === replacement.id ? replacement : entry)
}

/**
 * One decorated method's remembered failures, and the only writer of their store; each method applies one rule. Every
 * change reads the namespace's entries fresh and writes them back, so it builds on what other processes stored.
 */
export class MemoryEntries {
    private readonly storeKey: string
    private readonly expressions = new CompiledExpressionCache()

    constructor (
        private readonly store: InvestigationMemoryStore,
        namespace: string,
        private readonly maxNonMatchingCalls: number,
        private readonly logger: Logger,
    ) {
        this.storeKey = `${STORE_KEY_PREFIX}${namespace}`
    }

    async find (celVariables: CelCallVariables): Promise<MemoryEntry | undefined> {
        return findMatchingEntry(await this.read(), celVariables)
    }

    /** Stores a newly learned entry with one confirmation and returns it. */
    async remember (expressions: Pick<MemoryEntry, 'matcher' | 'builder'>, explanation: string, firstCall: CelCallVariables): Promise<MemoryEntry> {
        const entries = await this.read()
        const now = new Date()
        const entry = { id: randomUUID(), ...expressions, confirmations: 1, explanation, firstCall, nonMatchingCalls: [], failedCalls: [], rememberedAt: now, lastMatchedAt: now }
        // Appended, so when concurrent misses learn the same failure, the entry stored first keeps winning the match.
        await this.write([...entries, entry])
        return entry
    }

    async recordConfirmation (entry: MemoryEntry): Promise<void> {
        const entries = await this.read()
        const current = entries.find(candidate => candidate.id === entry.id)
        if (current) {
            await this.write(replaceEntry(entries, { ...current, confirmations: current.confirmations + 1 }))
        }
    }

    /** Keeps the failed call among the latest {@link FAILED_CALLS_KEPT} and drops the count to 0, so matching calls are confirmed again. */
    async recordFailure (entry: MemoryEntry, failedCall: FailedCall): Promise<void> {
        const entries = await this.read()
        const current = entries.find(candidate => candidate.id === entry.id)
        if (current) {
            const failedCalls = [...current.failedCalls, failedCall].slice(-FAILED_CALLS_KEPT)
            await this.write(replaceEntry(entries, { ...current, confirmations: 0, failedCalls }))
        }
    }

    /** Records that the entry's outcome was used unless `entry.lastMatchedAt` is under {@link MATCH_RECORD_INTERVAL_MS} old; logs a failed write instead of throwing. */
    async recordMatch (entry: MemoryEntry): Promise<void> {
        if (Date.now() - entry.lastMatchedAt.getTime() < MATCH_RECORD_INTERVAL_MS) {
            return
        }
        try {
            const entries = await this.read()
            const current = entries.find(candidate => candidate.id === entry.id)
            if (current) {
                await this.write(replaceEntry(entries, { ...current, lastMatchedAt: new Date() }))
            }
        } catch (error) {
            // Only bookkeeping, so it mustn't discard the outcome the entry built.
            this.logger.warn(`Couldn't record when a remembered failure last matched under ${this.storeKey}`, error)
        }
    }

    /**
     * Replaces the expressions and starts the count over, since they haven't been confirmed yet. A `nonMatchingCall` the
     * old matcher wrongly accepted is kept for later checks; past `maxNonMatchingCalls` of those, the entry is forgotten instead.
     */
    async adjust (
        entry: MemoryEntry,
        expressions: Pick<MemoryEntry, 'matcher' | 'builder'>,
        nonMatchingCall: CelCallVariables | undefined,
    ): Promise<void> {
        const entries = await this.read()
        const current = entries.find(candidate => candidate.id === entry.id)
        if (!current) {
            return
        }
        if (nonMatchingCall && current.nonMatchingCalls.length >= this.maxNonMatchingCalls) {
            this.logger.info(`Forgetting a remembered failure whose matcher wrongly accepted more than ${this.maxNonMatchingCalls} calls`)
            await this.write(entries.filter(candidate => candidate.id !== entry.id))
            return
        }
        await this.write(replaceEntry(entries, {
            ...current,
            matcher: expressions.matcher,
            builder: expressions.builder,
            confirmations: 1,
            nonMatchingCalls: nonMatchingCall ? [...current.nonMatchingCalls, nonMatchingCall] : current.nonMatchingCalls,
        }))
    }

    async forget (entry: MemoryEntry): Promise<void> {
        const entries = await this.read()
        const remaining = entries.filter(candidate => candidate.id !== entry.id)
        // Calls failing on one entry at once each forget it, and rewriting an unchanged value could overwrite another process's change.
        if (remaining.length < entries.length) {
            await this.write(remaining)
        }
    }

    private async read (): Promise<MemoryEntry[]> {
        const value = await this.store.get(this.storeKey)
        if (value === undefined) {
            return []
        }
        try {
            return parseStoredEntries(value, this.expressions)
        } catch (error) {
            // Memory is an optimization: an unreadable value (another version, or edited by hand) is relearned rather than fatal.
            this.logger.warn(`Ignoring unreadable memory stored under ${this.storeKey}, which the next change overwrites`, error)
            return []
        }
    }

    private async write (entries: MemoryEntry[]): Promise<void> {
        await this.store.set(this.storeKey, stringifyStoredEntries(entries))
    }
}
