import type { Logger } from '../../../logger'
import type { InvestigationContext } from '../../../types'
import { qualifiedMethodName } from '../../investigationContext'
import { addSourceMapLocationsToStackFrames } from '../sourceMaps/addSourceMapLocationsToStackFrames'
import { formatForLLM } from './formatForLLM'

const DEFAULT_SYSTEM_PROMPT = [
    'A method call in application code threw an error, and you stand in for that call.',
    'Your outcome decides what the call returns to its caller in place of the error.',
    'Investigate the error, then choose an outcome from the supplied schema. Only return a result or invoke a result tool when that gives a correct return value for this call; if neither does, choose one of the other outcomes instead of inventing one.',
    'Respond with a single JSON object that matches the supplied schema exactly.',
].join(' ')

export async function buildInvestigationPrompt (
    ctx: InvestigationContext,
    sanitizedArgs: unknown[],
    options: {
        prompt?: string | ((ctx: InvestigationContext) => string)
        systemPrompt?: string
        allowMethodSource?: boolean
    },
    logger?: Logger,
): Promise<{ systemPrompt: string, userPrompt: string }> {
    const userPrompt = typeof options.prompt === 'function'
        ? options.prompt({ ...ctx, args: sanitizedArgs })
        : options.prompt ?? await buildDefaultUserPrompt(ctx, sanitizedArgs, options.allowMethodSource, logger)

    return {
        systemPrompt: options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
        userPrompt,
    }
}

async function buildDefaultUserPrompt (ctx: InvestigationContext, sanitizedArgs: unknown[], allowMethodSource: boolean | undefined, logger: Logger | undefined): Promise<string> {
    const methodName = qualifiedMethodName(ctx)
    const formattedError = formatForLLM(ctx.error)
    const sourceMappedError = await addSourceMapLocationsToStackFrames(formattedError, logger)

    return [
        `Method: ${methodName}`,
        `Method metadata: ${JSON.stringify(ctx.methodMetadata)}`,
        `Call started at ${ctx.timing.startedAt.toISOString()} and failed after ${ctx.timing.durationMs} ms`,
        ...ctx.deployContext?.repository !== undefined ? [`Repository: ${ctx.deployContext.repository}`] : [],
        ...ctx.deployContext?.commit !== undefined ? [`Deployed commit: ${ctx.deployContext.commit}`] : [],
        ...allowMethodSource
            ? [`Method source (as loaded at runtime, so it may be compiled or minified):\n${ctx.methodSource}`]
            : [],
        `Arguments: ${formatForLLM(sanitizedArgs)}`,
        `Error:\n${sourceMappedError}`,
        ...sourceMappedError !== formattedError
            ? ['A stack frame\'s "[source map: …]" is its original source location as the compiled file\'s source map names it, usually relative to that compiled file. Find the file in the repository by the end of its path.']
            : [],
        `Your outcome replaces this failed call to method ${methodName}.`,
    ].join('\n')
}
