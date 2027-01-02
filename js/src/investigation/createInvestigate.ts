import { createCoreFunction } from '../core/createCoreFunction'
import type { Logger } from '../logger'
import type { Schema } from '../schema/types'
import type { InvestigationContext, TrypatchOptions } from '../types'
import { InProcessMemoryStore } from './aiInvestigation/memory'
import { validateAiInvestigationOptions } from './aiInvestigation/options/validateOptions'
import { runAiInvestigation } from './aiInvestigation/runAiInvestigation'

/** Resolves with the value the decorated method returns, or rejects with an error that ends the investigation. */
export type Investigate = (ctx: InvestigationContext, signal: AbortSignal) => Promise<unknown>

/**
 * Call it once for each decorated method, because each keeps its own memory. Throws `TrypatchConfigError` or
 * `TrypatchFatalError` for options that would fail every investigation.
 */
export function createInvestigate<S extends Schema, C> (options: TrypatchOptions<S, C>, logger: Logger): Investigate {
    const { customInvestigation, aiInvestigation } = options
    if (customInvestigation !== undefined) {
        return (ctx, signal) => customInvestigation.investigate(ctx, { signal })
    }
    validateAiInvestigationOptions(aiInvestigation)
    const coreFunction = createCoreFunction(aiInvestigation)
    const memoryStore = aiInvestigation.memory?.store ?? new InProcessMemoryStore()
    return (ctx, signal) => runAiInvestigation(ctx, aiInvestigation, coreFunction, memoryStore, logger, signal)
}
