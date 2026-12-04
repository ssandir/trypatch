import type { Logger } from '../../../logger'
import type { ResolvedOutcome } from '../../../types'
import { CelExpressionError } from '../cel'
import type { InvestigationOutcome, SourcedOutcome } from '../outcomeSchema'
import type { LanguageModelConversation } from '../providers/languageModel/conversation'
import { MemoryEntries, type MemoryEntry } from './entries'
import { buildOutcome, compileAdjustedExpressions } from './expressionChecks'
import { investigateAndLearn } from './learnEntry'
import { buildConfirmationPrompt, buildLearningInstructions, buildRelearnPrompt } from './memoryPrompt'
import { confirmationSchema, parseConfirmationVerdict } from './memorySchema'
import { fillMemoryOptionDefaults } from './memoryOptions'
import type { InvestigationMemoryOptions, LearnedOutcome, OutcomeRequest, MemoryOptionsWithDefaults } from './types'

// What's left once the conversation closes: apply the outcome, then update memory.
type ResolveAfterConversation<Result> = () => Promise<ResolvedOutcome<Result>>

/**
 * Decides and resolves one decorated method's failed calls; {@link MemoryEntries} makes every change to what's remembered.
 * Outcomes are resolved only after their conversation closes, so a result tool never holds a limiter slot.
 */
export class InvestigationMemory {
    private readonly options: MemoryOptionsWithDefaults
    private readonly entries: MemoryEntries

    constructor (options: InvestigationMemoryOptions, private readonly logger: Logger) {
        this.options = fillMemoryOptionDefaults(options)
        this.entries = new MemoryEntries(this.options.store, this.options.namespace, this.options.maxNonMatchingCalls, logger)
    }

    /** The call's resolved outcome from a trusted entry, a confirmation turn, or an investigation that learns a new entry. */
    async resolveOutcome<Result> (request: OutcomeRequest<Result>): Promise<ResolvedOutcome<Result>> {
        // A trusted entry needs no provider turn, so it skips the conversation.
        const entry = await this.entries.find(request.celVariables)
        if (entry && this.isTrusted(entry)) {
            const trustedOutcome = await this.buildOutcomeOrForgetEntry(entry, request)
            if (trustedOutcome) {
                return await this.resolveOrForget(entry, { outcome: trustedOutcome, source: 'memory' }, request)
            }
        }

        const resolveAfterConversation = await request.conversationRunner.run(async conversation => await this.decideInConversation(conversation, request))
        return await resolveAfterConversation()
    }

    // Decides only once the conversation starts, since `run` may wait before starting it and this or another process may have remembered the failure meanwhile.
    private async decideInConversation<Result> (conversation: LanguageModelConversation, request: OutcomeRequest<Result>): Promise<ResolveAfterConversation<Result>> {
        const entry = await this.entries.find(request.celVariables)
        if (entry) {
            const builtOutcome = await this.buildOutcomeOrForgetEntry(entry, request)
            if (builtOutcome && this.isTrusted(entry)) {
                return async () => await this.resolveOrForget(entry, { outcome: builtOutcome, source: 'memory' }, request)
            }
            if (builtOutcome) {
                return await this.confirmInConversation(conversation, entry, builtOutcome, request)
            }
        }
        return await this.learnInConversation(conversation, `${request.userPrompt}\n\n${buildLearningInstructions()}`, request)
    }

    private isTrusted (entry: MemoryEntry): boolean {
        return entry.confirmations >= this.options.confirmationsRequired
    }

    private async buildOutcomeOrForgetEntry (entry: MemoryEntry, request: OutcomeRequest<unknown>): Promise<InvestigationOutcome | undefined> {
        try {
            return buildOutcome(entry.builder, entry.explanation, request)
        } catch (error) {
            if (!(error instanceof CelExpressionError)) {
                throw error
            }
            this.logger.warn(`Forgetting a remembered failure whose builder failed: ${error.message}`)
            await this.entries.forget(entry)
            return undefined
        }
    }

    private async confirmInConversation<Result> (
        conversation: LanguageModelConversation,
        entry: MemoryEntry,
        builtOutcome: InvestigationOutcome,
        request: OutcomeRequest<Result>,
    ): Promise<ResolveAfterConversation<Result>> {
        const prompt = `${request.userPrompt}\n\n${buildConfirmationPrompt(entry, builtOutcome)}`
        const verdict = parseConfirmationVerdict(await conversation.send(prompt, confirmationSchema))
        if (verdict.type === 'confirm') {
            await this.entries.recordConfirmation(entry)
            const confirmedOutcome = { ...builtOutcome, explanation: verdict.explanation }
            return async () => await this.resolveOrForget(entry, { outcome: confirmedOutcome, source: 'memoryConfirmation' }, request)
        }

        // Throws CelExpressionError when the adjusted expressions fail their check, which fails this investigation.
        const adjusted = compileAdjustedExpressions(verdict, entry, request)
        if (adjusted.acceptsCurrentCall) {
            await this.entries.adjust(entry, adjusted, undefined)
            const adjustedOutcome = buildOutcome(adjusted.builder, verdict.explanation, request)
            return async () => await this.resolveOrForget(entry, { outcome: adjustedOutcome, source: 'memoryConfirmation' }, request)
        }
        await this.entries.adjust(entry, adjusted, request.celVariables)
        return await this.learnInConversation(conversation, buildRelearnPrompt(), request)
    }

    private async learnInConversation<Result> (conversation: LanguageModelConversation, userPrompt: string, request: OutcomeRequest<Result>): Promise<ResolveAfterConversation<Result>> {
        const learned = await investigateAndLearn(conversation, userPrompt, request, this.options.expressionRetries, this.logger)
        return async () => await this.resolveAndRemember(learned, request)
    }

    private async resolveOrForget<Result> (entry: MemoryEntry, sourcedOutcome: SourcedOutcome, request: OutcomeRequest<Result>): Promise<ResolvedOutcome<Result>> {
        const resolved = await request.resolveOutcome(sourcedOutcome)
        const { outcome } = sourcedOutcome
        // Error outcomes are the remembered decision and other payloads were checked before reuse, so only a result tool fails here.
        if (resolved.type === 'error' && outcome.type === 'resultTool') {
            this.logger.warn(`Forgetting a remembered failure whose result tool ${outcome.toolName} failed`, resolved.error)
            await this.entries.forget(entry)
        }
        return resolved
    }

    private async resolveAndRemember<Result> ({ outcome, expressions }: LearnedOutcome, request: OutcomeRequest<Result>): Promise<ResolvedOutcome<Result>> {
        const resolved = await request.resolveOutcome({ outcome, source: 'investigation' })
        // A learned outcome whose result tool failed would be forgotten on its first reuse, so it isn't stored.
        if (expressions && !(resolved.type === 'error' && outcome.type === 'resultTool')) {
            await this.entries.remember(expressions, outcome.explanation, request.celVariables)
        }
        return resolved
    }
}
