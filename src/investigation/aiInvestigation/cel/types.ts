import type { InvestigationContext } from '../../../types'

/** The failed call as the investigation sees it (args after `sanitizeArgs`), with `error` and `args` converted to data CEL can read. */
export type CelCallVariables = Pick<InvestigationContext, 'error' | 'args' | 'methodName' | 'methodMetadata' | 'timing'>

/** What a builder expression sees: the call's variables plus `steps`, the results of the builder's earlier steps by step name. */
export type CelBuilderVariables = CelCallVariables & { steps: Record<string, unknown> }

export type CompiledCelExpression<Result, Variables extends CelCallVariables = CelCallVariables> = {
    source: string
    /** Throws `CelExpressionError` when evaluation fails or the result doesn't fit the expression's kind. */
    evaluate: (variables: Variables) => Result
}
