import { TrypatchConfigError } from '../../../errors'
import type { InvestigationMemoryOptions, ResolvedMemoryOptions } from './types'

// The learning investigation plus two agreeing confirmations, so one wrong investigation can't be reused for every matching call.
const DEFAULT_CONFIRMATIONS_REQUIRED = 3

/** Throws {@link TrypatchConfigError} on memory options that can't work, so it surfaces when the decorator is applied. */
export function validateMemoryOptions (options: InvestigationMemoryOptions): void {
    const { confirmationsRequired } = options
    if (confirmationsRequired !== undefined && (!Number.isInteger(confirmationsRequired) || confirmationsRequired < 1)) {
        throw new TrypatchConfigError('aiInvestigation.memory.confirmationsRequired must be a positive integer')
    }
}

export function resolveMemoryOptions (options: InvestigationMemoryOptions): ResolvedMemoryOptions {
    return {
        confirmationsRequired: options.confirmationsRequired ?? DEFAULT_CONFIRMATIONS_REQUIRED,
    }
}
