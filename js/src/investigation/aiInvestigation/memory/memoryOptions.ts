import { TrypatchConfigError } from '../../../errors'
import type { InvestigationMemoryOptions } from './types'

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
