import type { InvestigationMemoryStore } from './types'

/** The default store: one decorated method's memory, kept in this process. */
export class InProcessMemoryStore implements InvestigationMemoryStore {
    private readonly values = new Map<string, string>()

    get (key: string): Promise<string | undefined> {
        return Promise.resolve(this.values.get(key))
    }

    set (key: string, value: string): Promise<void> {
        this.values.set(key, value)
        return Promise.resolve()
    }
}
