import { TrypatchConfigError } from '../../../errors'
import { InProcessMemoryStore } from './memoryStore'
import type { InvestigationMemoryOptions, MemoryOptionsWithDefaults } from './types'

// The learning investigation plus two agreeing confirmations, so one wrong investigation can't be reused for every matching call.
const DEFAULT_CONFIRMATIONS_REQUIRED = 3
const DEFAULT_EXPRESSION_RETRIES = 1
const DEFAULT_MAX_NON_MATCHING_CALLS = 5
// The in-process store belongs to one decorated method, so there's nothing to keep apart.
const IN_PROCESS_NAMESPACE = 'in-process'

function assertIntegerAtLeast (value: number | undefined, minimum: number, option: string): void {
    if (value !== undefined && (!Number.isInteger(value) || value < minimum)) {
        throw new TrypatchConfigError(`aiInvestigation.memory.${option} must be an integer of at least ${minimum}`)
    }
}

/** Throws {@link TrypatchConfigError} on memory options that can't work, so it surfaces when the decorator is applied. */
export function validateMemoryOptions (options: InvestigationMemoryOptions): void {
    assertIntegerAtLeast(options.confirmationsRequired, 1, 'confirmationsRequired')
    assertIntegerAtLeast(options.expressionRetries, 0, 'expressionRetries')
    assertIntegerAtLeast(options.maxNonMatchingCalls, 0, 'maxNonMatchingCalls')
    if (options.store === undefined) {
        return
    }
    // The type already requires both; this catches JavaScript callers.
    if (typeof options.store.get !== 'function' || typeof options.store.set !== 'function') {
        throw new TrypatchConfigError('aiInvestigation.memory.store must have get and set functions')
    }
    // A shared store holds every decorated method's memory, and class names can collide or change once minified.
    if (typeof options.namespace !== 'string' || options.namespace === '') {
        throw new TrypatchConfigError('aiInvestigation.memory.namespace is required with a store')
    }
}

export function fillMemoryOptionDefaults (options: InvestigationMemoryOptions): MemoryOptionsWithDefaults {
    return {
        confirmationsRequired: options.confirmationsRequired ?? DEFAULT_CONFIRMATIONS_REQUIRED,
        expressionRetries: options.expressionRetries ?? DEFAULT_EXPRESSION_RETRIES,
        maxNonMatchingCalls: options.maxNonMatchingCalls ?? DEFAULT_MAX_NON_MATCHING_CALLS,
        store: options.store ?? new InProcessMemoryStore(),
        namespace: options.namespace ?? IN_PROCESS_NAMESPACE,
    }
}
