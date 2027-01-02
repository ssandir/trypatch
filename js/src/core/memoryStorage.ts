import { withDeadline } from '../abort/withDeadline'
import type { InvestigationMemoryStore } from '../investigation/aiInvestigation/memory'
import type { ReadMemoryReply } from './types'

/** Resolves with the store's error instead of rejecting. */
export async function readMemory (store: InvestigationMemoryStore, key: string, signal: AbortSignal | undefined): Promise<ReadMemoryReply> {
    try {
        const text = await withDeadline(async () => await store.get(key), { signal })
        return { value: text ?? null }
    } catch (error) {
        return { error: String(error) }
    }
}

/** Resolves with the store's error, or `null` when it stored the value. */
export async function writeMemory (
    store: InvestigationMemoryStore,
    { key, value }: { key: string, value: string },
    signal: AbortSignal | undefined,
): Promise<string | null> {
    try {
        await withDeadline(async () => await store.set(key, value), { signal })
        return null
    } catch (error) {
        return String(error)
    }
}
