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

type ConfirmationTurnResult
    = | { type: 'entryStillMatches', sourcedOutcome: SourcedOutcome }
        | { type: 'entryStoppedMatching', newFailure: LearnedOutcome }

/**
 * Decides and resolves one decorated method's failed calls; {@link MemoryEntries} makes every change to what's remembered.
 * Outcomes are resolved only after their conversation closes, so a result tool never holds a limiter slot.
 */
export class InvestigationMemory {
    private readonly options: MemoryOptionsWithDefaults
    private readonly entries: MemoryEntries
    // Running confirmations by entry id, so other calls an entry matches wait for its verdict instead of asking again.
    private readonly runningConfirmations = new Map<string, Promise<unknown>>()

    constructor (options: InvestigationMemoryOptions, private readonly logger: Logger) {
        this.options = fillMemoryOptionDefaults(options)
        this.entries = new MemoryEntries(this.options.store, this.options.namespace, this.options.maxNonMatchingCalls, logger)
    }

    /** The call's resolved outcome from a trusted entry, a confirmation turn, or an investigation that learns a new entry. */
    async resolveOutcome<Result> (request: OutcomeRequest<Result>): Promise<ResolvedOutcome<Result>> {
        return await this.reuseConfirmOrInvestigate(request, false)
    }

    // No await between the running-confirmation check and `confirm` registering one, so two calls can't both start one.
    private async reuseConfirmOrInvestigate<Result> (request: OutcomeRequest<Result>, waitedForConfirmation: boolean): Promise<ResolvedOutcome<Result>> {
        const entry = await this.entries.find(request.celVariables)
        if (!entry) {
            return await this.investigate(request)
        }

        const runningConfirmation = this.runningConfirmations.get(entry.id)
        if (runningConfirmation) {
            // A failed confirmation is the confirming call's to report; this call only needs the entries it leaves behind.
            await runningConfirmation.catch(() => undefined)
            return await this.reuseConfirmOrInvestigate(request, true)
        }

        let builtOutcome: InvestigationOutcome
        try {
            builtOutcome = buildOutcome(entry.builder, entry.explanation, request)
        } catch (error) {
            if (!(error instanceof CelExpressionError)) {
                throw error
            }
            return await this.forgetAndInvestigate(entry, error, request)
        }

        if (waitedForConfirmation || entry.confirmations >= this.options.confirmationsRequired) {
            return await this.resolveOrForget(entry, { outcome: builtOutcome, source: 'memory' }, request)
        }
        return await this.confirm(entry, builtOutcome, request)
    }

    private async forgetAndInvestigate<Result> (entry: MemoryEntry, builderError: CelExpressionError, request: OutcomeRequest<Result>): Promise<ResolvedOutcome<Result>> {
        this.logger.warn(`Forgetting a remembered failure whose builder failed: ${builderError.message}`)
        await this.entries.forget(entry)
        return await this.investigate(request)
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

    private async confirm<Result> (entry: MemoryEntry, builtOutcome: InvestigationOutcome, request: OutcomeRequest<Result>): Promise<ResolvedOutcome<Result>> {
        const confirmation = this.confirmAndResolve(entry, builtOutcome, request)
        this.runningConfirmations.set(entry.id, confirmation)
        try {
            return await confirmation
        } finally {
            this.runningConfirmations.delete(entry.id)
        }
    }

    // Waiting calls wait for the resolution too, so a result tool failure that forgets the entry sends them to investigate.
    private async confirmAndResolve<Result> (entry: MemoryEntry, builtOutcome: InvestigationOutcome, request: OutcomeRequest<Result>): Promise<ResolvedOutcome<Result>> {
        const confirmationTurnResult = await request.conversationRunner.run(async conversation => await this.confirmInConversation(conversation, entry, builtOutcome, request))
        return confirmationTurnResult.type === 'entryStillMatches'
            ? await this.resolveOrForget(entry, confirmationTurnResult.sourcedOutcome, request)
            : await this.resolveAndRemember(confirmationTurnResult.newFailure, request)
    }

    private async confirmInConversation (
        conversation: LanguageModelConversation,
        entry: MemoryEntry,
        builtOutcome: InvestigationOutcome,
        request: OutcomeRequest<unknown>,
    ): Promise<ConfirmationTurnResult> {
        const prompt = `${request.userPrompt}\n\n${buildConfirmationPrompt(entry, builtOutcome)}`
        const verdict = parseConfirmationVerdict(await conversation.send(prompt, confirmationSchema))
        if (verdict.type === 'confirm') {
            await this.entries.recordConfirmation(entry)
            return { type: 'entryStillMatches', sourcedOutcome: { outcome: { ...builtOutcome, explanation: verdict.explanation }, source: 'memoryConfirmation' } }
        }

        // Throws CelExpressionError when the adjusted expressions fail their check, which fails this investigation.
        const adjusted = compileAdjustedExpressions(verdict, entry, request)
        if (adjusted.acceptsCurrentCall) {
            await this.entries.adjust(entry, adjusted, undefined)
            return { type: 'entryStillMatches', sourcedOutcome: { outcome: buildOutcome(adjusted.builder, verdict.explanation, request), source: 'memoryConfirmation' } }
        }
        await this.entries.adjust(entry, adjusted, request.celVariables)
        return { type: 'entryStoppedMatching', newFailure: await investigateAndLearn(conversation, buildRelearnPrompt(), request, this.options.expressionRetries, this.logger) }
    }

    private async investigate<Result> (request: OutcomeRequest<Result>): Promise<ResolvedOutcome<Result>> {
        const learningPrompt = `${request.userPrompt}\n\n${buildLearningInstructions()}`
        const learned = await request.conversationRunner.run(async conversation =>
            await investigateAndLearn(conversation, learningPrompt, request, this.options.expressionRetries, this.logger))
        return await this.resolveAndRemember(learned, request)
    }
}
