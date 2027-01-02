import { formatForLLM } from '../investigation/aiInvestigation/prompt/formatForLLM'
import { addSourceMapLocationsToStackFrames } from '../investigation/aiInvestigation/sourceMaps/addSourceMapLocationsToStackFrames'
import { qualifiedMethodName } from '../investigation/investigationContext'
import type { Logger } from '../logger'
import type { AiInvestigationOptions, InvestigationContext } from '../types'
import { convertToCelValue } from './convertToCelValue'
import { convertToCoreValue } from './convertToCoreValue'

const SOURCE_MAP_NOTE = 'A stack frame\'s "[source map: …]" is its original source location as the compiled file\'s source map names it, usually relative to that compiled file. Find the file in the repository by the end of its path.'

/** What `FailedCall` in the core's `investigation/prompt.rs` reads. `ctx` has the arguments after `sanitizeArgs`. */
export async function convertFailedCallToCoreJson (
    ctx: InvestigationContext,
    { investigationBehavior = {}, memory }: Pick<AiInvestigationOptions, 'investigationBehavior' | 'memory'>,
    logger: Logger | undefined,
): Promise<string> {
    const { prompt, allowMethodSource } = investigationBehavior
    const userPrompt = typeof prompt === 'function' ? prompt(ctx) : prompt
    const error = formatForLLM(ctx.error)
    return JSON.stringify({
        userPrompt,
        functionKind: ctx.methodMetadata.className === undefined ? 'TypeScript function' : 'TypeScript method',
        functionName: qualifiedMethodName(ctx),
        startedAt: ctx.timing.startedAt.toISOString(),
        durationMs: ctx.timing.durationMs,
        repository: ctx.deployContext?.repository,
        deployedCommit: ctx.deployContext?.commit,
        sourceCode: allowMethodSource ? ctx.methodSource : undefined,
        sourceCodeNote: 'as loaded at runtime, so it may be compiled or minified',
        arguments: formatForLLM(ctx.args),
        // The consumer's own prompt replaces it, so reading source maps would be for nothing.
        error: userPrompt === undefined ? await addAndExplainSourceMapLocations(error, logger) : error,
        data: memory && convertToCoreValue({ error: convertToCelValue(ctx.error), args: convertToCelValue(ctx.args) }),
    })
}

async function addAndExplainSourceMapLocations (error: string, logger: Logger | undefined): Promise<string> {
    const errorWithLocations = await addSourceMapLocationsToStackFrames(error, logger)
    return errorWithLocations === error ? error : `${errorWithLocations}\n${SOURCE_MAP_NOTE}`
}
