import { compileCelBuilder, compileCelMatcher, type CelBuilderVariables, type CompiledCelExpression } from '../../../cel'
import { compileBuilder } from '../../builder'
import type { BuilderSource } from '../../memorySchema'
import type { OutcomeBuilder } from '../../types'

/** Compiles each expression source once; sources stay cached for the process, since only paid-for model turns add new ones. */
export class CompiledExpressionCache {
    private readonly matchers = new Map<string, CompiledCelExpression<boolean>>()
    private readonly builderExpressions = new Map<string, CompiledCelExpression<unknown, CelBuilderVariables>>()

    matcher (source: string): CompiledCelExpression<boolean> {
        const cached = this.matchers.get(source) ?? compileCelMatcher(source)
        this.matchers.set(source, cached)
        return cached
    }

    builder (source: BuilderSource): OutcomeBuilder {
        return compileBuilder(source, expression => this.builderExpression(expression))
    }

    private builderExpression (source: string): CompiledCelExpression<unknown, CelBuilderVariables> {
        const cached = this.builderExpressions.get(source) ?? compileCelBuilder(source)
        this.builderExpressions.set(source, cached)
        return cached
    }
}
