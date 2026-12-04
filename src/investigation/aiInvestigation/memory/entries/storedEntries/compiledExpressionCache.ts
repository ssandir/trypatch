import { compileCelBuilder, compileCelMatcher, type CelBuilderVariables, type CompiledCelExpression } from '../../../cel'

/** Compiles each expression source once; sources stay cached for the process, since only paid-for model turns add new ones. */
export class CompiledExpressionCache {
    private readonly matchers = new Map<string, CompiledCelExpression<boolean>>()
    private readonly builders = new Map<string, CompiledCelExpression<unknown, CelBuilderVariables>>()

    matcher (source: string): CompiledCelExpression<boolean> {
        const cached = this.matchers.get(source) ?? compileCelMatcher(source)
        this.matchers.set(source, cached)
        return cached
    }

    builder (source: string): CompiledCelExpression<unknown, CelBuilderVariables> {
        const cached = this.builders.get(source) ?? compileCelBuilder(source)
        this.builders.set(source, cached)
        return cached
    }
}
