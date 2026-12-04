import type { Logger } from '../../../logger'
import type { ResolvedOutcome } from '../../../types'
import { CelExpressionError } from '../cel'
import type { SourcedOutcome } from '../outcomeSchema'
import type { LanguageModelConversation } from '../providers/languageModel/conversation'
import { runBuilder, ToolStepError } from './builder'
import { FAILED_ENTRIES_KEPT, MemoryEntries, type FailedEntry, type MemoryEntry } from './entries'
import { compileAdjustedExpressions } from './expressionChecks'
import { investigateAndLearn } from './learnEntry'
import { buildConfirmationPrompt, buildLearningInstructions, buildRelearnPrompt } from './memoryPrompt'
import { confirmationSchema, parseConfirmationVerdict } from './memorySchema'
import { fillMemoryOptionDefaults } from './memoryOptions'
import type { BuilderRunResult, BuiltOutcome, InvestigationMemoryOptions, OutcomeRequest, MemoryOptionsWithDefaults } from './types'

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
        const { entry } = await this.entries.findMatches(request.celVariables)
        if (entry && this.isTrusted(entry)) {
            const builderRun = await this.runBuilderOrMarkFailed(entry, request)
            if (builderRun.type === 'builderSucceeded') {
                return await this.resolveAndUpdateEntry(entry, { outcome: builderRun.built.outcome, source: 'memory' }, request)
            }
        }

        const resolveAfterConversation = await request.conversationRunner.run(async conversation => await this.decideInConversation(conversation, request))
        return await resolveAfterConversation()
    }

    // Decides only once the conversation starts, since `run` may wait before starting it and this or another process may have remembered the failure meanwhile.
    private async decideInConversation<Result> (conversation: LanguageModelConversation, request: OutcomeRequest<Result>): Promise<ResolveAfterConversation<Result>> {
        const { entry, failedEntries } = await this.entries.findMatches(request.celVariables)
        if (!entry) {
            return await this.learnInConversation(conversation, `${request.userPrompt}\n\n${buildLearningInstructions(failedEntries)}`, request)
        }
        // Tool steps hold the conversation's limiter slot here, since a confirmation turn shows the model their outcome.
        const builderRun = await this.runBuilderOrMarkFailed(entry, request)
        if (builderRun.type === 'builderFailed') {
            const failedEntriesToShow = [...failedEntries, builderRun.failedEntry].slice(-FAILED_ENTRIES_KEPT)
            return await this.learnInConversation(conversation, `${request.userPrompt}\n\n${buildLearningInstructions(failedEntriesToShow)}`, request)
        }
        if (this.isTrusted(entry)) {
            return async () => await this.resolveAndUpdateEntry(entry, { outcome: builderRun.built.outcome, source: 'memory' }, request)
        }
        return await this.confirmInConversation(conversation, entry, builderRun.built, failedEntries, request)
    }

    private isTrusted (entry: MemoryEntry): boolean {
        return entry.confirmations >= this.options.confirmationsRequired
    }

    private async runBuilderOrMarkFailed (entry: MemoryEntry, request: OutcomeRequest<unknown>): Promise<BuilderRunResult> {
        try {
            return { type: 'builderSucceeded', built: await runBuilder(entry.builder, entry.explanation, request) }
        } catch (error) {
            // A tool step stopped by the call's abort says nothing about the entry.
            request.signal?.throwIfAborted()
            if (!(error instanceof CelExpressionError || error instanceof ToolStepError)) {
                throw error
            }
            this.logger.warn(`No longer reusing a remembered failure whose builder failed: ${error.message}`)
            const failedEntry = await this.entries.markFailed(entry, request.celVariables, { type: 'builderFailed', message: error.message })
            return { type: 'builderFailed', failedEntry }
        }
    }

    private async confirmInConversation<Result> (
        conversation: LanguageModelConversation,
        entry: MemoryEntry,
        built: BuiltOutcome,
        failedEntries: FailedEntry[],
        request: OutcomeRequest<Result>,
    ): Promise<ResolveAfterConversation<Result>> {
        const prompt = `${request.userPrompt}\n\n${buildConfirmationPrompt(entry, built, failedEntries)}`
        const verdict = parseConfirmationVerdict(await conversation.send(prompt, confirmationSchema))
        if (verdict.type === 'confirm') {
            await this.entries.recordConfirmation(entry)
            const confirmedOutcome = { ...built.outcome, explanation: verdict.explanation }
            return async () => await this.resolveAndUpdateEntry(entry, { outcome: confirmedOutcome, source: 'memoryConfirmation' }, request)
        }

        // Throws CelExpressionError when the adjusted expressions fail their check, which fails this investigation.
        const adjusted = await compileAdjustedExpressions(verdict, entry, request)
        if (adjusted.acceptsCurrentCall) {
            // Runs before saving, so an adjusted builder that fails for this call fails the investigation and leaves the entry as it was.
            const adjustedBuilt = await runBuilder(adjusted.builder, verdict.explanation, request)
            await this.entries.adjust(entry, adjusted, undefined)
            return async () => await this.resolveAndUpdateEntry(entry, { outcome: adjustedBuilt.outcome, source: 'memoryConfirmation' }, request)
        }
        await this.entries.adjust(entry, adjusted, request.celVariables)
        return await this.learnInConversation(conversation, buildRelearnPrompt(failedEntries), request)
    }

    private async learnInConversation<Result> (conversation: LanguageModelConversation, userPrompt: string, request: OutcomeRequest<Result>): Promise<ResolveAfterConversation<Result>> {
        const { outcome, expressions } = await investigateAndLearn(conversation, userPrompt, request, this.options.expressionRetries, this.logger)
        const sourcedOutcome: SourcedOutcome = { outcome, source: 'investigation' }
        if (expressions) {
            // Stored while the slot is still held, so calls queued behind this one confirm the entry instead of each investigating the failure again.
            const learnedEntry = await this.entries.remember(expressions, outcome.explanation, request.celVariables)
            return async () => await this.resolveAndUpdateEntry(learnedEntry, sourcedOutcome, request)
        }
        return async () => await request.resolveOutcome(sourcedOutcome)
    }

    private async resolveAndUpdateEntry<Result> (entry: MemoryEntry, sourcedOutcome: SourcedOutcome, request: OutcomeRequest<Result>): Promise<ResolvedOutcome<Result>> {
        const resolved = await request.resolveOutcome(sourcedOutcome)
        const { outcome } = sourcedOutcome
        // Error outcomes are the remembered decision and other payloads were checked before they were remembered or reused, so only a result tool fails here.
        if (resolved.type === 'error' && outcome.type === 'resultTool') {
            this.logger.warn(`No longer reusing a remembered failure whose result tool ${outcome.toolName} failed`, resolved.error)
            const message = `${resolved.error.name}: ${resolved.error.message}`
            await this.entries.markFailed(entry, request.celVariables, { type: 'resultToolFailed', toolName: outcome.toolName, message })
        } else {
            await this.entries.recordMatch(entry)
        }
        return resolved
    }
}
