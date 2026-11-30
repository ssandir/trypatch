import type { JSONSchema } from 'json-schema-to-ts'
import {
    TrypatchCannotDetermineError,
    TrypatchNoApplicableOutcomeError,
    TrypatchUncertainResultError,
} from '../../errors'
import type {
    AiInvestigationOptions,
    CustomErrorDefinition,
    InvestigationContext,
    ResolvedOutcome,
    ResultTool,
} from '../../types'
import type { Logger } from '../../logger'
import { buildInvestigationPrompt } from './prompt/buildPrompt'
import { qualifiedMethodName } from '../investigationContext'
import type { Schema, SchemaInfer } from '../../schema/types'
import { parseParameter, parseWithSchema } from '../../schema/utils'
import { withSafeToolbox } from './tools/builtin'
import { callTool } from './tools/tool'
import { createInvestigationVault } from './redact/flareRedact'
import { LanguageModelConversation } from './providers/languageModel/conversation'
import type { LanguageModelInvestigationOptions } from './providers/languageModel/types'
import type { InvestigationProviderConfig } from './providers/types'
import type { InvestigationOutcome } from './outcomeSchema'
import {
    buildOutcomeEnvelopeSchema,
    buildOutcomeSchema,
    outcomeSchemaOptions,
    parseProviderOutcome,
} from './outcomeSchema'

async function applyOutcome<S extends Schema, C> (
    outcome: InvestigationOutcome,
    resultSchema: S | undefined,
    customErrors: CustomErrorDefinition[] | undefined,
    resultTools: ResultTool<S, C>[] | undefined,
    toolContext: C | undefined,
    signal: AbortSignal | undefined,
): Promise<SchemaInfer<S>> {
    switch (outcome.type) {
        case 'error': {
            const definition = customErrors?.find(candidate => candidate.errorConstructor.name === outcome.error)
            if (!definition) {
                throw new Error(`Investigation returned unregistered custom error: ${outcome.error}`)
            }

            throw new definition.errorConstructor(
                parseParameter(definition.errorParameterSchema, outcome.errorSchema, `${outcome.error} parameters`),
            )
        }
        case 'resultTool': {
            const tool = resultTools?.find(resultTool => resultTool.name === outcome.toolName)
            if (!tool) {
                throw new Error(`Result tool ${outcome.toolName} is not registered`)
            }

            return await callTool(tool, outcome.input, toolContext, { signal })
        }
        case 'result':
            return parseWithSchema(resultSchema, outcome.result, 'investigation result') as SchemaInfer<S>
        case 'cannotDetermine':
            throw new TrypatchCannotDetermineError(outcome.reason)
        case 'uncertain':
            throw new TrypatchUncertainResultError(outcome.reason)
        case 'noApplicableOutcome':
            throw new TrypatchNoApplicableOutcomeError(outcome.reason)
    }
}

// Never throws, so onAiInvestigationEnd sees the AI's explanation alongside whatever error the outcome ends with.
async function resolveOutcome<S extends Schema, C> (
    outcome: InvestigationOutcome,
    resultSchema: S | undefined,
    customErrors: CustomErrorDefinition[] | undefined,
    resultTools: ResultTool<S, C>[] | undefined,
    toolContext: C | undefined,
    signal: AbortSignal | undefined,
): Promise<ResolvedOutcome<SchemaInfer<S>>> {
    signal?.throwIfAborted()
    try {
        return {
            type: 'result',
            result: await applyOutcome(outcome, resultSchema, customErrors, resultTools, toolContext, signal),
            explanation: outcome.explanation,
        }
    } catch (error) {
        return {
            type: 'error',
            error: error instanceof Error ? error : new Error(String(error), { cause: error }),
            explanation: outcome.explanation,
        }
    }
}

async function requestOutcomeInOneTurn<C> (
    investigationProvider: InvestigationProviderConfig,
    prompts: { systemPrompt: string, userPrompt: string },
    outcomeSchema: JSONSchema,
    options: LanguageModelInvestigationOptions<C>,
): Promise<unknown> {
    const conversation = await LanguageModelConversation.open(investigationProvider, prompts.systemPrompt, options)
    try {
        return await conversation.send(prompts.userPrompt, outcomeSchema)
    } finally {
        await conversation.close()
    }
}

export async function runAiInvestigation<S extends Schema, C> (
    ctx: InvestigationContext,
    options: AiInvestigationOptions<S, C>,
    logger?: Logger,
    signal?: AbortSignal,
): Promise<unknown> {
    const {
        resultSchema,
        investigationProvider,
        investigationBehavior = {},
        redactConfig,
        toolContext,
        investigationTools,
        mcpServers,
        resultTools,
        customErrors,
        limiter,
        onAiInvestigationEnd,
    } = options
    const sanitizedArgs = investigationBehavior.sanitizeArgs
        ? investigationBehavior.sanitizeArgs(ctx.args)
        : ctx.args
    const schemaOptions = outcomeSchemaOptions(options)
    const prompts = buildInvestigationPrompt(ctx, sanitizedArgs, investigationBehavior)
    const requestOutcome = async (): Promise<unknown> => await requestOutcomeInOneTurn(investigationProvider, prompts, buildOutcomeSchema(schemaOptions), {
        investigationTools: withSafeToolbox({ error: ctx.error, args: sanitizedArgs }, investigationTools, investigationBehavior.allowSafeToolbox),
        toolContext,
        vault: createInvestigationVault(redactConfig),
        mcpServers,
        logger,
        signal,
    })
    const response = limiter ? await limiter.run(requestOutcome) : await requestOutcome()

    const outcome = parseProviderOutcome(response, buildOutcomeEnvelopeSchema(schemaOptions))
    const resolved = await resolveOutcome(outcome, resultSchema, customErrors, resultTools, toolContext, signal)
    
    signal?.throwIfAborted()

    logger?.info(`Investigation of ${qualifiedMethodName(ctx)} ended with outcome ${resolved.type}`, resolved.explanation)

    await onAiInvestigationEnd?.(ctx, resolved)

    if (resolved.type === 'error') {
        throw resolved.error
    }

    return resolved.result
}
