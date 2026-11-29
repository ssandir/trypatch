import { Environment, type ParseResult } from '@marcbachmann/cel-js'
import { CelExpressionError } from './CelExpressionError'
import type { CompiledCelExpression } from './types'

// Mixed-type map literals let a builder write an outcome object. Optional types (`.?`) stay off since the library
// marks them experimental; `has()` covers missing fields.
const environment = new Environment({
    homogeneousAggregateLiterals: false,
    limits: {
        maxAstNodes: 500,
        maxDepth: 32,
        maxListElements: 100,
        maxMapEntries: 100,
        maxCallArguments: 8,
    },
}).registerVariable('input', 'dyn')

function messageFromThrownValue (thrown: unknown): string {
    return thrown instanceof Error ? thrown.message : String(thrown)
}

function parseOrThrowCelError (source: string): ParseResult {
    try {
        return environment.parse(source)
    } catch (error) {
        throw new CelExpressionError(`Invalid CEL expression: ${messageFromThrownValue(error)}`, { cause: error })
    }
}

function compileEvaluator (source: string, allowedTypes: readonly string[] | undefined): (input: unknown) => unknown {
    const parsed = parseOrThrowCelError(source)
    const checked = parsed.check()
    if (!checked.valid) {
        throw new CelExpressionError(`Invalid CEL expression: ${messageFromThrownValue(checked.error)}`, { cause: checked.error })
    }
    if (allowedTypes && checked.type !== undefined && !allowedTypes.includes(checked.type)) {
        throw new CelExpressionError(`CEL expression must return ${allowedTypes.join(' or ')}, but returns ${checked.type}`)
    }

    return (input) => {
        try {
            // The library types results as `any`; `unknown` keeps callers checking them.
            const result: unknown = parsed({ input })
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
    const run = compileEvaluator(source, ['bool', 'dyn'])
    return {
        source,
        evaluate: (input) => {
            const result = run(input)
            if (typeof result !== 'boolean') {
                throw new CelExpressionError(`CEL matcher must return a bool, but returned ${typeof result}`)
            }
            return result
        },
    }
}

/** Parses and type-checks an outcome builder once; its result is plain data, with integers as numbers. */
export function compileCelBuilder (source: string): CompiledCelExpression<unknown> {
    const run = compileEvaluator(source, undefined)
    return {
        source,
        evaluate: input => convertBigIntsToNumbers(run(input)),
    }
}
