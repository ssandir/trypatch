import { CelExpressionError, type CelCallVariables, type CompiledCelExpression } from '../../cel'
import type { MemoryEntry } from './types'

// A failing matcher counts as no match, so a broken expression never reuses an outcome.
function acceptsCall (matcher: CompiledCelExpression<boolean>, celVariables: CelCallVariables): boolean {
    try {
        return matcher.evaluate(celVariables)
    } catch (error) {
        if (error instanceof CelExpressionError) {
            return false
        }
        throw error
    }
}

/** The earliest entry whose matcher accepts the call. */
export function findMatchingEntry (entries: MemoryEntry[], celVariables: CelCallVariables): MemoryEntry | undefined {
    return entries.find(entry => acceptsCall(entry.matcher, celVariables))
}
