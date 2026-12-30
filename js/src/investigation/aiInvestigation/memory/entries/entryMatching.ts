import { CelExpressionError, type CelCallVariables, type CompiledCelExpression } from '../../cel'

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

type WithMatcher = { matcher: CompiledCelExpression<boolean> }

/** The earliest entry whose matcher accepts the call. */
export function findMatchingEntry<Entry extends WithMatcher> (entries: Entry[], celVariables: CelCallVariables): Entry | undefined {
    return entries.find(entry => acceptsCall(entry.matcher, celVariables))
}

/** Every entry whose matcher accepts the call, in stored order. */
export function filterMatchingEntries<Entry extends WithMatcher> (entries: Entry[], celVariables: CelCallVariables): Entry[] {
    return entries.filter(entry => acceptsCall(entry.matcher, celVariables))
}
