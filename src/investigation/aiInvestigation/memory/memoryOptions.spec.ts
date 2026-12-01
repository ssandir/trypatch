import type { InvestigationMemoryStore } from './entries'
import { validateMemoryOptions } from './memoryOptions'
import type { InvestigationMemoryOptions } from './types'

describe('validateMemoryOptions', () => {
    const store: InvestigationMemoryStore = { get: () => Promise.resolve(undefined), set: () => Promise.resolve() }

    it.each<[string, InvestigationMemoryOptions, string]>([
        ['a negative expressionRetries', { expressionRetries: -1 }, 'aiInvestigation.memory.expressionRetries must be an integer of at least 0'],
        ['a fractional maxNonMatchingCalls', { maxNonMatchingCalls: 1.5 }, 'aiInvestigation.memory.maxNonMatchingCalls must be an integer of at least 0'],
        ['a store without a namespace', { store }, 'aiInvestigation.memory.namespace is required with a store'],
        ['a store with an empty namespace', { store, namespace: '' }, 'aiInvestigation.memory.namespace is required with a store'],
        // A JavaScript caller, which the type can't stop.
        ['a store without set', { store: { get: store.get } as unknown as InvestigationMemoryStore, namespace: 'pricing' }, 'aiInvestigation.memory.store must have get and set functions'],
    ])('should reject %s', (_label, options, message) => {
        expect(() => validateMemoryOptions(options)).toThrow(message)
    })

    it('should accept a store with a namespace, and no store without one', () => {
        expect(() => validateMemoryOptions({ store, namespace: 'pricing' })).not.toThrow()
        expect(() => validateMemoryOptions({})).not.toThrow()
    })
})
