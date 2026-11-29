export type CompiledCelExpression<Result> = {
    source: string
    /** Throws `CelExpressionError` when evaluation fails or the result doesn't fit the expression's kind. */
    evaluate: (input: unknown) => Result
}
