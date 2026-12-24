import type { JSONSchema } from 'json-schema-to-ts'
import type { AiInvestigationOptions, InvestigationContext, ResolvedOutcome } from '../../types'
import type { Logger } from '../../logger'
import { buildInvestigationPrompt } from './prompt/buildPrompt'
import { qualifiedMethodName } from '../investigationContext'
import type { Schema, SchemaInfer } from '../../schema/types'
import { createInvestigationToolbox } from './tools/builtin'
import { createInvestigationVault } from './redact/flareRedact'
import { ConversationRunner } from './providers/languageModel/conversationRunner'
import { InvestigationToolset } from './providers/languageModel/investigationToolset'
import { buildCelCallVariables } from './cel'
import type { InvestigationMemory } from './memory'
import {
    buildOutcomeEnvelopeSchema,
    buildOutcomeSchema,
    outcomeSchemaOptions,
    parseProviderOutcome,
    type SourcedOutcome,
} from './outcomeSchema'
import { resolveOutcome } from './resolveOutcome'

async function investigateInOneTurn (
    conversationRunner: Pick<ConversationRunner, 'sendOneTurn'>,
    userPrompt: string,
    outcomeSchema: JSONSchema,
    outcomeEnvelopeSchema: JSONSchema,
): Promise<SourcedOutcome> {
    const response = await conversationRunner.sendOneTurn(userPrompt, outcomeSchema)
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
    const prompts = await buildInvestigationPrompt(ctx, sanitizedArgs, investigationBehavior, logger)
    const celVariables = memory ? buildCelCallVariables(ctx, sanitizedArgs) : undefined
    const toolset = new InvestigationToolset({
        investigationTools: createInvestigationToolbox({
            sanitizedFailedCall: { error: ctx.error, args: sanitizedArgs },
            celVariables,
            investigationTools,
            allowSafeToolbox: investigationBehavior.allowSafeToolbox,
        }),
        toolContext,
        mcpServers,
        logger,
        signal,
    })
    const conversationRunner = new ConversationRunner(investigationProvider, prompts.systemPrompt, limiter, {
        toolset,
        vault: createInvestigationVault(redactConfig),
        signal,
    })
    const outcomeSchema = buildOutcomeSchema(schemaOptions)
    const outcomeEnvelopeSchema = buildOutcomeEnvelopeSchema(schemaOptions)

    const outcomeApplicationContext = { resultSchema, customErrors, resultTools, toolContext, signal }
    let resolved: ResolvedOutcome<SchemaInfer<S>>
    try {
        resolved = memory && celVariables
            ? await memory.resolveOutcome({
                celVariables,
                userPrompt: prompts.userPrompt,
                outcomeSchema,
                outcomeEnvelopeSchema,
                payloadSchemas: { resultSchema, customErrors, resultTools },
                conversationRunner,
                toolset,
                signal,
                resolveOutcome: async sourcedOutcome => await resolveOutcome(sourcedOutcome, outcomeApplicationContext),
            })
            : await resolveOutcome(await investigateInOneTurn(conversationRunner, prompts.userPrompt, outcomeSchema, outcomeEnvelopeSchema), outcomeApplicationContext)
    } finally {
        await toolset.close()
    }

    logger?.info(`Investigation of ${qualifiedMethodName(ctx)} ended with outcome ${resolved.type} from ${resolved.source}`, resolved.explanation)

    await onAiInvestigationEnd?.(ctx, resolved)

    if (resolved.type === 'error') {
        throw resolved.error
    }

    return resolved.result
}
