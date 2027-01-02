import { convertFailedCallToCoreJson } from '../../core/convertFailedCallToCoreJson'
import type { DecoratedFunction } from '../../core/generated/core'
import { runSteps } from '../../core/runSteps'
import type { Logger } from '../../logger'
import type { Schema } from '../../schema/types'
import type { AiInvestigationOptions, InvestigationContext } from '../../types'
import { qualifiedMethodName } from '../investigationContext'

/** Replaces `runAiInvestigation` once the core also runs tools and memory. Until then only tests call it. */
export async function runAiInvestigationOnCore<S extends Schema, C> (
    ctx: InvestigationContext,
    options: AiInvestigationOptions<S, C>,
    coreFunction: DecoratedFunction,
    logger?: Logger,
    signal?: AbortSignal,
): Promise<unknown> {
    const { investigationBehavior = {}, onAiInvestigationEnd } = options
    const sanitizedCtx = { ...ctx, args: investigationBehavior.sanitizeArgs?.(ctx.args) ?? ctx.args }
    const failedCallJson = await convertFailedCallToCoreJson(sanitizedCtx, investigationBehavior, logger)
    const investigation = coreFunction.startInvestigation(failedCallJson)
    let resolved
    try {
        resolved = await runSteps(investigation, options, logger, signal)
    } finally {
        investigation.free()
    }

    logger?.info(`Investigation of ${qualifiedMethodName(ctx)} ended with outcome ${resolved.type} from ${resolved.source}`, resolved.explanation)

    await onAiInvestigationEnd?.(ctx, resolved)

    if (resolved.type === 'error') {
        throw resolved.error
    }

    return resolved.result
}
