import type { InvestigationContext } from '../../../types'

/** The failed call as the investigation sees it (args after `sanitizeArgs`), with `error` and `args` converted to data CEL can read. */
export type CelCallVariables = Pick<InvestigationContext, 'error' | 'args' | 'methodName' | 'methodMetadata' | 'timing'>

export type CompiledCelExpression<Result> = {
    source: string
    /** Throws `CelExpressionError` when evaluation fails or the result doesn't fit the expression's kind. */
    evaluate: (variables: CelCallVariables) => Result
}
