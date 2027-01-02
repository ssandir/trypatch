import { convertFailedCallToCoreJson } from '../../core/convertFailedCallToCoreJson'
import type { DecoratedFunction } from '../../core/generated/core'
import { runSteps } from '../../core/runSteps'
import { ToolRunner } from '../../core/toolRunner'
import type { Logger } from '../../logger'
import type { Schema } from '../../schema/types'
import type { AiInvestigationOptions, InvestigationContext } from '../../types'
import { qualifiedMethodName } from '../investigationContext'
import type { InvestigationMemoryStore } from './memory'

/** Replaces `runAiInvestigation` in the next step. Until then only tests call it. */
export async function runAiInvestigationOnCore<S extends Schema, C> (
    ctx: InvestigationContext,
    options: AiInvestigationOptions<S, C>,
    coreFunction: DecoratedFunction,
    memoryStore: InvestigationMemoryStore,
    logger?: Logger,
    signal?: AbortSignal,
): Promise<unknown> {
    const { investigationBehavior, onAiInvestigationEnd } = options
    const sanitizedCtx = { ...ctx, args: investigationBehavior?.sanitizeArgs?.(ctx.args) ?? ctx.args }
    const failedCallJson = await convertFailedCallToCoreJson(sanitizedCtx, options, logger)
    const investigation = coreFunction.startInvestigation(failedCallJson)
    const toolRunner = new ToolRunner(sanitizedCtx, options, logger, signal)
    let resolved
    try {
        resolved = await runSteps(investigation, { options, toolRunner, memoryStore, logger, signal })
    } finally {
        await toolRunner.close()
        investigation.free()
    }

    logger?.info(`Investigation of ${qualifiedMethodName(ctx)} ended with outcome ${resolved.type} from ${resolved.source}`, resolved.explanation)

    await onAiInvestigationEnd?.(ctx, resolved)

    if (resolved.type === 'error') {
        throw resolved.error
    }

    return resolved.result
}
