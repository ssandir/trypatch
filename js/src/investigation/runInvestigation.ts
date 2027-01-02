import { withDeadline } from '../abort/withDeadline'
import type { Investigate } from './createInvestigate'
import { buildInvestigationContext } from './investigationContext'
import { TrypatchFatalError, TrypatchLimitedError } from '../errors'
import type { Logger } from '../logger'
import type { Schema } from '../schema/types'
import type { CallTiming, MethodDescriptor, TrypatchOptions } from '../types'

function shouldPropagateCustomError (investigationError: unknown, options: TrypatchOptions<any, any>): boolean {
    return 'customInvestigation' in options
        ? options.customInvestigation.customErrors?.some(definition => investigationError instanceof definition.errorConstructor) ?? false
        : options.aiInvestigation.customErrors?.some(definition => definition.propagate && investigationError instanceof definition.errorConstructor) ?? false
}

export async function runInvestigation<
    S extends Schema,
    C = unknown,
> (
    error: unknown,
    options: TrypatchOptions<S, C>,
    investigate: Investigate,
    logger: Logger,
    methodDescriptor: MethodDescriptor,
    receiver: unknown,
    args: unknown[],
    timing: CallTiming,
): Promise<unknown> {
    let signal: AbortSignal | undefined

    try {
        const investigationContext = buildInvestigationContext(error, methodDescriptor, receiver, args, timing, options.deployContext)
        await options.onInvestigationStart?.(investigationContext)
        signal = options.getSignal?.(investigationContext)
        return await withDeadline(
            deadlineSignal => investigate(investigationContext, deadlineSignal),
            { signal, timeout: { ms: options.timeoutMs, label: 'Investigation' } },
        )
    } catch (investigationError) {
        // Whoever controls a signal handles its abort.
        signal?.throwIfAborted()

        // An expected skip under load, so it's a warning rather than an investigation failure.
        if (investigationError instanceof TrypatchLimitedError) {
            logger.warn(`Investigation skipped, rethrowing the original error: ${investigationError.message}`, investigationError)
            throw error
        }

        if (investigationError instanceof TrypatchFatalError) {
            throw investigationError
        }

        if (shouldPropagateCustomError(investigationError, options)) {
            throw investigationError
        }

        logger.error('Investigation failed, rethrowing the original error', investigationError)
        throw error
    }
}
