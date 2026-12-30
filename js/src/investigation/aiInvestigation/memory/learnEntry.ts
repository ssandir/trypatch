import type { Logger } from '../../../logger'
import { CelExpressionError } from '../cel'
import { parseOutcomePayload, type InvestigationOutcome } from '../outcomeSchema'
import type { LanguageModelConversation } from '../providers/languageModel/conversation'
import { compileLearnedExpressions } from './expressionChecks'
import { buildExpressionRetryPrompt } from './memoryPrompt'
import { parseLearningResponse, withLearnedExpressions } from './memorySchema'
import type { LearnedExpressions, LearningResponse } from './memorySchema'
import type { MemoryEntry } from './entries'
import type { LearnedOutcome, OutcomeRequest } from './types'

async function sendLearningTurn (conversation: LanguageModelConversation, userPrompt: string, request: OutcomeRequest): Promise<LearningResponse> {
    const response = await conversation.send(userPrompt, withLearnedExpressions(request.outcomeSchema))
    return parseLearningResponse(response, withLearnedExpressions(request.outcomeEnvelopeSchema))
}

function payloadFitsSchemas (outcome: InvestigationOutcome, request: OutcomeRequest): boolean {
    try {
        parseOutcomePayload(outcome, request.payloadSchemas)
        return true
    } catch {
        return false
    }
}

async function compileOrRetry (
    conversation: LanguageModelConversation,
    expressions: LearnedExpressions | null,
    outcome: InvestigationOutcome,
    request: OutcomeRequest,
    retriesLeft: number,
    logger: Logger | undefined,
): Promise<Pick<MemoryEntry, 'matcher' | 'builder'> | undefined> {
    if (!expressions) {
        return undefined
    }
    try {
        return await compileLearnedExpressions(expressions, outcome, request)
    } catch (error) {
        if (!(error instanceof CelExpressionError)) {
            throw error
        }
        if (retriesLeft === 0) {
            logger?.warn(`Memory expressions still fail their check, so this failure isn't remembered: ${error.message}`)
            return undefined
        }
        const retry = await sendLearningTurn(conversation, buildExpressionRetryPrompt(error.message), request)
        return await compileOrRetry(conversation, retry.memory, outcome, request, retriesLeft - 1, logger)
    }
}

/**
 * Sends a learning turn and checks the matcher and builder the model writes next to its outcome, sending their check
 * failure back for up to `expressionRetries` more turns. The outcome is used either way; expressions only once they pass.
 */
export async function investigateAndLearn (
    conversation: LanguageModelConversation,
    userPrompt: string,
    request: OutcomeRequest,
    expressionRetries: number,
    logger: Logger | undefined,
): Promise<LearnedOutcome> {
    const { outcome, memory } = await sendLearningTurn(conversation, userPrompt, request)
    // An outcome that doesn't fit the method's schemas fails as this call's error; no expressions can make it worth reusing.
    if (!payloadFitsSchemas(outcome, request)) {
        return { outcome, expressions: undefined }
    }
    return { outcome, expressions: await compileOrRetry(conversation, memory, outcome, request, expressionRetries, logger) }
}
