import type { CelCallVariables } from '../cel'
import type { InvestigationOutcome } from '../outcomeSchema'
import type { LearnedExpressions } from './memorySchema'

export type LearningResponse = {
    outcome: InvestigationOutcome
    /** `null` when the model judged this failure not reusable. */
    memory: LearnedExpressions | null
}

export type ConfirmationPromptInput = {
    matcher: string
    builder: string
    exclusions: string[]
    /** The builder's result for the current call, before it's validated as an outcome. */
    builtOutcome: unknown
    firstCall: CelCallVariables
    excludedCalls: CelCallVariables[]
}
