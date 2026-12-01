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
import { createInvestigationToolbox } from './tools/builtin'
import { callTool } from './tools/tool'
import { createInvestigationVault } from './redact/flareRedact'
import { LanguageModelConversation } from './providers/languageModel/conversation'
import type { LanguageModelInvestigationOptions } from './providers/languageModel/types'
import { buildCelCallVariables } from './cel'
import type { InvestigationLimiterLike } from './limiter'
import type { ConversationRunner, InvestigationMemory, SourcedOutcome } from './memory'
import type { InvestigationProviderConfig } from './providers/types'
import type { InvestigationOutcome } from './outcomeSchema'
import {
    buildOutcomeEnvelopeSchema,
    buildOutcomeSchema,
    outcomeSchemaOptions,
    parseOutcomePayload,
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
    const payload = parseOutcomePayload(outcome, { resultSchema, customErrors, resultTools })
    switch (payload.type) {
        case 'error':
            throw new payload.definition.errorConstructor(payload.parameter)
        case 'resultTool':
            return await callTool(payload.tool, payload.rawInput, toolContext, { signal })
        case 'result':
            return payload.result
        case 'cannotDetermine':
            throw new TrypatchCannotDetermineError(payload.reason)
        case 'uncertain':
            throw new TrypatchUncertainResultError(payload.reason)
        case 'noApplicableOutcome':
            throw new TrypatchNoApplicableOutcomeError(payload.reason)
    }
}

// Never throws, so onAiInvestigationEnd sees the AI's explanation alongside whatever error the outcome ends with.
async function resolveOutcome<S extends Schema, C> (
    { outcome, source }: SourcedOutcome,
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
            source,
        }
    } catch (error) {
        return {
            type: 'error',
            error: error instanceof Error ? error : new Error(String(error), { cause: error }),
            explanation: outcome.explanation,
            source,
        }
    }
}

function createConversationRunner<C> (
    investigationProvider: InvestigationProviderConfig,
    systemPrompt: string,
    limiter: InvestigationLimiterLike | undefined,
    options: LanguageModelInvestigationOptions<C>,
): ConversationRunner {
    return async (talk) => {
        const talkInOpenConversation = async () => {
            const conversation = await LanguageModelConversation.open(investigationProvider, systemPrompt, options)
            try {
                return await talk(conversation)
            } finally {
                await conversation.close()
            }
        }
        return limiter ? await limiter.run(talkInOpenConversation) : await talkInOpenConversation()
    }
}

async function investigateInOneTurn (
    runConversation: ConversationRunner,
    userPrompt: string,
    outcomeSchema: JSONSchema,
    outcomeEnvelopeSchema: JSONSchema,
): Promise<SourcedOutcome> {
    const response = await runConversation(async conversation => await conversation.send(userPrompt, outcomeSchema))
    return { outcome: parseProviderOutcome(response, outcomeEnvelopeSchema), source: 'investigation' }
}

export async function runAiInvestigation<S extends Schema, C> (
    ctx: InvestigationContext,
    options: AiInvestigationOptions<S, C>,
    logger?: Logger,
    signal?: AbortSignal,
    memory?: InvestigationMemory,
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
    const celVariables = memory ? buildCelCallVariables(ctx, sanitizedArgs) : undefined
    const runConversation = createConversationRunner(investigationProvider, prompts.systemPrompt, limiter, {
        investigationTools: createInvestigationToolbox({
            callContext: { error: ctx.error, args: sanitizedArgs },
            celVariables,
            investigationTools,
            allowSafeToolbox: investigationBehavior.allowSafeToolbox,
        }),
        toolContext,
        vault: createInvestigationVault(redactConfig),
        mcpServers,
        logger,
        signal,
    })
    const outcomeSchema = buildOutcomeSchema(schemaOptions)
    const outcomeEnvelopeSchema = buildOutcomeEnvelopeSchema(schemaOptions)

    const sourcedOutcome = memory && celVariables
        ? await memory.obtainOutcome({
            celVariables,
            userPrompt: prompts.userPrompt,
            outcomeSchema,
            outcomeEnvelopeSchema,
            payloadSchemas: { resultSchema, customErrors, resultTools },
            runConversation,
        })
        : await investigateInOneTurn(runConversation, prompts.userPrompt, outcomeSchema, outcomeEnvelopeSchema)
    const resolved = await resolveOutcome(sourcedOutcome, resultSchema, customErrors, resultTools, toolContext, signal)
    
    signal?.throwIfAborted()

    logger?.info(`Investigation of ${qualifiedMethodName(ctx)} ended with outcome ${resolved.type} from ${resolved.source}`, resolved.explanation)

    await onAiInvestigationEnd?.(ctx, resolved)

    if (resolved.type === 'error') {
        throw resolved.error
    }

    return resolved.result
}
