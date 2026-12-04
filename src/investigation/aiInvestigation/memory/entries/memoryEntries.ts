import { randomUUID } from 'node:crypto'
import type { Logger } from '../../../../logger'
import type { CelCallVariables } from '../../cel'
import { filterMatchingEntries, findMatchingEntry } from './entryMatching'
import { CompiledExpressionCache, parseStoredEntries, stringifyStoredEntries } from './storedEntries'
import type { EntryFailure, FailedEntry, InvestigationMemoryStore, MemoryEntry, NamespaceEntries } from './types'

const STORE_KEY_PREFIX = 'trypatch:memory:'

// Trusted reuses otherwise wrote the whole namespace on every matching call, widening the window for overwriting another process's change.
export const MATCH_RECORD_INTERVAL_MS = 60_000
// Per failure, since unrelated failures mustn't push each other out; older ones add prompt length without telling the model much more.
export const FAILED_ENTRIES_KEPT = 3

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

    /** The earliest entry whose matcher accepts the call, and the latest {@link FAILED_ENTRIES_KEPT} failed entries whose matcher does. */
    async findMatches (celVariables: CelCallVariables): Promise<{ entry: MemoryEntry | undefined, failedEntries: FailedEntry[] }> {
        const stored = await this.read()
        return {
            entry: findMatchingEntry(stored.entries, celVariables),
            failedEntries: filterMatchingEntries(stored.failedEntries, celVariables).slice(-FAILED_ENTRIES_KEPT),
        }
    }

    /** Stores a newly learned entry with one confirmation and returns it. */
    async remember (expressions: Pick<MemoryEntry, 'matcher' | 'builder'>, explanation: string, firstCall: CelCallVariables): Promise<MemoryEntry> {
        const stored = await this.read()
        const now = new Date()
        const entry = { id: randomUUID(), ...expressions, confirmations: 1, explanation, firstCall, nonMatchingCalls: [], rememberedAt: now, lastMatchedAt: now }
        // Appended, so when concurrent misses learn the same failure, the entry stored first keeps winning the match.
        await this.write({ ...stored, entries: [...stored.entries, entry] })
        return entry
    }

    async recordConfirmation (entry: MemoryEntry): Promise<void> {
        const stored = await this.read()
        const current = stored.entries.find(candidate => candidate.id === entry.id)
        if (current) {
            await this.write({ ...stored, entries: replaceEntry(stored.entries, { ...current, confirmations: current.confirmations + 1 }) })
        }
    }

    /** Records that the entry's outcome was used unless `entry.lastMatchedAt` is under {@link MATCH_RECORD_INTERVAL_MS} old; logs a failed write instead of throwing. */
    async recordMatch (entry: MemoryEntry): Promise<void> {
        if (Date.now() - entry.lastMatchedAt.getTime() < MATCH_RECORD_INTERVAL_MS) {
            return
        }
        try {
            const stored = await this.read()
            const current = stored.entries.find(candidate => candidate.id === entry.id)
            if (current) {
                await this.write({ ...stored, entries: replaceEntry(stored.entries, { ...current, lastMatchedAt: new Date() }) })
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
        const stored = await this.read()
        const current = stored.entries.find(candidate => candidate.id === entry.id)
        if (!current) {
            return
        }
        if (nonMatchingCall && current.nonMatchingCalls.length >= this.maxNonMatchingCalls) {
            this.logger.info(`Forgetting a remembered failure whose matcher wrongly accepted more than ${this.maxNonMatchingCalls} calls`)
            await this.write({ ...stored, entries: stored.entries.filter(candidate => candidate.id !== entry.id) })
            return
        }
        await this.write({
            ...stored,
            entries: replaceEntry(stored.entries, {
                ...current,
                matcher: expressions.matcher,
                builder: expressions.builder,
                confirmations: 1,
                nonMatchingCalls: nonMatchingCall ? [...current.nonMatchingCalls, nonMatchingCall] : current.nonMatchingCalls,
            }),
        })
    }

    /**
     * Sets the entry aside with the call it failed for and returns the failed entry; one that another call already set aside
     * isn't stored again. Of the failed entries whose matcher accepts that call, the same failure, the latest {@link FAILED_ENTRIES_KEPT} are kept.
     */
    async markFailed (entry: MemoryEntry, failedCall: CelCallVariables, failure: EntryFailure): Promise<FailedEntry> {
        const failedEntry: FailedEntry = {
            id: entry.id,
            matcher: entry.matcher,
            builder: entry.builder,
            explanation: entry.explanation,
            firstCall: entry.firstCall,
            failedCall,
            failedAt: new Date(),
            failure,
        }
        const stored = await this.read()
        // Calls failing on one entry at once each set it aside, and rewriting an unchanged value could overwrite another process's change.
        if (stored.entries.some(candidate => candidate.id === entry.id)) {
            const failedEntries = [...stored.failedEntries, failedEntry]
            const sameFailureBeyondKept = filterMatchingEntries(failedEntries, failedCall).slice(0, -FAILED_ENTRIES_KEPT)
            await this.write({
                entries: stored.entries.filter(candidate => candidate.id !== entry.id),
                failedEntries: failedEntries.filter(candidate => !sameFailureBeyondKept.includes(candidate)),
            })
        }
        return failedEntry
    }

    private async read (): Promise<NamespaceEntries> {
        const value = await this.store.get(this.storeKey)
        if (value === undefined) {
            return { entries: [], failedEntries: [] }
        }
        try {
            return parseStoredEntries(value, this.expressions)
        } catch (error) {
            // Memory is an optimization: an unreadable value (another version, or edited by hand) is relearned rather than fatal.
            this.logger.warn(`Ignoring unreadable memory stored under ${this.storeKey}, which the next change overwrites`, error)
            return { entries: [], failedEntries: [] }
        }
    }

    private async write (namespaceEntries: NamespaceEntries): Promise<void> {
        await this.store.set(this.storeKey, stringifyStoredEntries(namespaceEntries))
    }
}
