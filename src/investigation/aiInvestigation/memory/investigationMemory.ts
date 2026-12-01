import type { Logger } from '../../../logger'
import { CelExpressionError } from '../cel'
import type { InvestigationOutcome } from '../outcomeSchema'
import type { LanguageModelConversation } from '../providers/languageModel/conversation'
import { InProcessMemoryStore, MemoryEntries, type MemoryEntry } from './entries'
import { buildOutcome, compileAdjustedExpressions } from './expressionChecks'
import { investigateAndLearn } from './learnEntry'
import { buildConfirmationPrompt, buildLearningInstructions, buildRelearnPrompt } from './memoryPrompt'
import { confirmationSchema, parseConfirmationVerdict } from './memorySchema'
import { resolveMemoryOptions } from './memoryOptions'
import type { InvestigationMemoryOptions, OutcomeRequest, ResolvedMemoryOptions, SourcedOutcome } from './types'

// Turns that send a failed expression check back to the model; becomes a memory option in the next step.
const EXPRESSION_RETRIES = 1

/** Decides how one decorated method's failed call gets its outcome; {@link MemoryEntries} makes every change to what's remembered. */
export class InvestigationMemory {
    private readonly options: ResolvedMemoryOptions
    private readonly entries: MemoryEntries
    // Running confirmations by entry id, so other calls an entry matches wait for its verdict instead of asking again.
    private readonly runningConfirmations = new Map<string, Promise<SourcedOutcome>>()

    constructor (options: InvestigationMemoryOptions, private readonly logger: Logger) {
        this.options = resolveMemoryOptions(options)
        this.entries = new MemoryEntries(new InProcessMemoryStore(), logger)
    }

    /** The call's outcome from a trusted entry, a confirmation turn, or an investigation that learns a new entry. */
    async obtainOutcome (request: OutcomeRequest): Promise<SourcedOutcome> {
        return await this.reuseConfirmOrInvestigate(request, false)
    }

    // No await between the running-confirmation check and `confirm` registering one, so two calls can't both start one.
    private async reuseConfirmOrInvestigate (request: OutcomeRequest, waitedForConfirmation: boolean): Promise<SourcedOutcome> {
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
            return { outcome: builtOutcome, source: 'memory' }
        }
        return await this.confirm(entry, builtOutcome, request)
    }

    private async forgetAndInvestigate (entry: MemoryEntry, builderError: CelExpressionError, request: OutcomeRequest): Promise<SourcedOutcome> {
        this.logger.warn(`Forgetting a remembered failure whose builder failed: ${builderError.message}`)
        await this.entries.forget(entry)
        return await this.investigate(request)
    }

    private async confirm (entry: MemoryEntry, builtOutcome: InvestigationOutcome, request: OutcomeRequest): Promise<SourcedOutcome> {
        const confirmation = request.conversationRunner.run(async conversation => await this.confirmInConversation(conversation, entry, builtOutcome, request))
        this.runningConfirmations.set(entry.id, confirmation)
        try {
            return await confirmation
        } finally {
            this.runningConfirmations.delete(entry.id)
        }
    }

    private async confirmInConversation (
        conversation: LanguageModelConversation,
        entry: MemoryEntry,
        builtOutcome: InvestigationOutcome,
        request: OutcomeRequest,
    ): Promise<SourcedOutcome> {
        const prompt = `${request.userPrompt}\n\n${buildConfirmationPrompt(entry, builtOutcome)}`
        const verdict = parseConfirmationVerdict(await conversation.send(prompt, confirmationSchema))
        if (verdict.type === 'confirm') {
            await this.entries.recordConfirmation(entry)
            return { outcome: { ...builtOutcome, explanation: verdict.explanation }, source: 'memoryConfirmation' }
        }

        // Throws CelExpressionError when the adjusted expressions fail their check, which fails this investigation.
        const adjusted = compileAdjustedExpressions(verdict, entry, request)
        if (adjusted.matchesCall) {
            await this.entries.adjust(entry, adjusted, undefined)
            return { outcome: buildOutcome(adjusted.builder, verdict.explanation, request), source: 'memoryConfirmation' }
        }
        await this.entries.adjust(entry, adjusted, request.celVariables)
        return await this.learn(conversation, buildRelearnPrompt(), request)
    }

    private async investigate (request: OutcomeRequest): Promise<SourcedOutcome> {
        const learningPrompt = `${request.userPrompt}\n\n${buildLearningInstructions()}`
        return await request.conversationRunner.run(async conversation => await this.learn(conversation, learningPrompt, request))
    }

    private async learn (conversation: LanguageModelConversation, userPrompt: string, request: OutcomeRequest): Promise<SourcedOutcome> {
        const { outcome, expressions } = await investigateAndLearn(conversation, userPrompt, request, EXPRESSION_RETRIES, this.logger)
        if (expressions) {
            await this.entries.remember(expressions, outcome.explanation, request.celVariables)
        }
        return { outcome, source: 'investigation' }
    }
}
