import { Environment, type ParseResult } from '@marcbachmann/cel-js'
import { CelExpressionError } from './CelExpressionError'
import type { CelBuilderVariables, CelCallVariables, CompiledCelExpression } from './types'

// Mixed-type map literals let a builder write an outcome object. Optional types (`.?`) stay off since the library
// marks them experimental; `has()` covers missing fields.
const matcherEnvironment = new Environment({
    homogeneousAggregateLiterals: false,
    limits: {
        maxAstNodes: 500,
        maxDepth: 32,
        maxListElements: 100,
        maxMapEntries: 100,
        maxCallArguments: 8,
    },
})
    .registerVariable('error', 'dyn')
    .registerVariable('args', 'list')
    .registerVariable('methodName', 'string')
    .registerVariable('methodMetadata', 'map')
    .registerVariable('timing', 'map')
    // Servers often send JSON as text, e.g. an HTTP error's body or an MCP tool's text content.
    .registerFunction('parseJson(string): dyn', (text: string): unknown => JSON.parse(text))

// Matchers run against every entry on every failure, so only builders see the results of the steps they ran.
const builderEnvironment = matcherEnvironment.clone().registerVariable('steps', 'map')

function messageFromThrownValue (thrown: unknown): string {
    return thrown instanceof Error ? thrown.message : String(thrown)
}

function parseOrThrowCelError (environment: Environment, source: string): ParseResult {
    try {
        return environment.parse(source)
    } catch (error) {
        throw new CelExpressionError(`Invalid CEL expression: ${messageFromThrownValue(error)}`, { cause: error })
    }
}

function compileEvaluator<Variables extends CelCallVariables> (
    environment: Environment,
    source: string,
    allowedTypes: readonly string[] | undefined,
): (variables: Variables) => unknown {
    const parsed = parseOrThrowCelError(environment, source)
    const checked = parsed.check()
    if (!checked.valid) {
        throw new CelExpressionError(`Invalid CEL expression: ${messageFromThrownValue(checked.error)}`, { cause: checked.error })
    }
    if (allowedTypes && checked.type !== undefined && !allowedTypes.includes(checked.type)) {
        throw new CelExpressionError(`CEL expression must return ${allowedTypes.join(' or ')}, but returns ${checked.type}`)
    }

    return (variables) => {
        try {
            // The library types results as `any`; `unknown` keeps callers checking them.
            const result: unknown = parsed(variables)
            return result
        } catch (error) {
            throw new CelExpressionError(`CEL evaluation failed: ${messageFromThrownValue(error)}`, { cause: error })
        }
    }
}

// CEL integers come back as `BigInt`, which result schemas and JSON reject.
function convertBigIntsToNumbers (value: unknown): unknown {
    if (typeof value === 'bigint') {
        const number = Number(value)
        if (!Number.isSafeInteger(number)) {
            throw new CelExpressionError(`CEL result contains ${value}, outside the safe integer range`)
        }
        return number
    }
    if (Array.isArray(value)) {
        return value.map(convertBigIntsToNumbers)
    }
    if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, convertBigIntsToNumbers(entry)]))
    }
    return value
}

/** Parses and type-checks a matcher once; throws {@link CelExpressionError} unless it can return a `bool`. */
export function compileCelMatcher (source: string): CompiledCelExpression<boolean> {
    const run = compileEvaluator<CelCallVariables>(matcherEnvironment, source, ['bool', 'dyn'])
    return {
        source,
        evaluate: (variables) => {
            const result = run(variables)
            if (typeof result !== 'boolean') {
                throw new CelExpressionError(`CEL matcher must return a bool, but returned ${typeof result}`)
            }
            return result
        },
    }
}

/** Parses and type-checks a builder expression once; it can read `steps`, and its result is plain data, with integers as numbers. */
export function compileCelBuilder (source: string): CompiledCelExpression<unknown, CelBuilderVariables> {
    const run = compileEvaluator<CelBuilderVariables>(builderEnvironment, source, undefined)
    return {
        source,
        evaluate: variables => convertBigIntsToNumbers(run(variables)),
    }
}
