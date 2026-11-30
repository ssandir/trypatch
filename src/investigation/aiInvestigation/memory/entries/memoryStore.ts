import type { MemoryEntry, MemoryStore } from './types'

// Entries are replaced rather than mutated, so a caller holding one from `list` never sees it change underneath.
export class InProcessMemoryStore implements MemoryStore {
    private entries: MemoryEntry[] = []

    list (): Promise<MemoryEntry[]> {
        return Promise.resolve(this.entries)
    }

    add (entry: MemoryEntry): Promise<void> {
        this.entries = [...this.entries, entry]
        return Promise.resolve()
    }

    update (id: string, changes: Partial<Omit<MemoryEntry, 'id'>>): Promise<void> {
        this.entries = this.entries.map(entry => entry.id === id ? { ...entry, ...changes } : entry)
        return Promise.resolve()
    }

    incrementConfirmations (id: string): Promise<void> {
        this.entries = this.entries.map(entry => entry.id === id ? { ...entry, confirmations: entry.confirmations + 1 } : entry)
        return Promise.resolve()
    }

    remove (id: string): Promise<void> {
        this.entries = this.entries.filter(entry => entry.id !== id)
        return Promise.resolve()
    }
}
