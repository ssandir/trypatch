import { types } from 'node:util'
import type { InvestigationContext } from '../../../types'
import type { CelCallVariables } from './types'

// An error's `message`, `cause` and `errors` are non-enumerable own properties; `stack` changes with every deploy.
function ownKeysToConvert (value: object): string[] {
    return value instanceof Error
        ? Object.getOwnPropertyNames(value).filter(key => key !== 'stack')
        : Object.keys(value)
}

function convertDataProperties (value: object, ancestors: Set<object>): Record<string, unknown> {
    const converted: Record<string, unknown> = value instanceof Error ? { name: value.name } : {}
    for (const key of ownKeysToConvert(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key)
        if (descriptor && 'value' in descriptor && descriptor.value !== undefined && typeof descriptor.value !== 'function') {
            converted[key] = convertBelowAncestors(descriptor.value, ancestors)
        }
    }
    return converted
}

// `ancestors` holds the values on the current path, so a cycle becomes `null` but a value shared by two arguments doesn't.
function convertBelowAncestors (value: unknown, ancestors: Set<object>): unknown {
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
        return null
    }
    if (value === null || typeof value !== 'object' || value instanceof Date || value instanceof Uint8Array) {
        return value
    }
    // Proxy traps are application code, like getters.
    if (ancestors.has(value) || types.isProxy(value)) {
        return null
    }

    ancestors.add(value)
    try {
        const convertItem = (item: unknown): unknown => convertBelowAncestors(item, ancestors)
        if (Array.isArray(value)) {
            return value.map(convertItem)
        }
        if (types.isSet(value)) {
            return Array.from(Set.prototype.values.call(value), convertItem)
        }
        if (types.isMap(value)) {
            return Object.fromEntries(Array.from(Map.prototype.entries.call(value), ([key, entry]) => [String(key), convertItem(entry)]))
        }
        return convertDataProperties(value, ancestors)
    } finally {
        ancestors.delete(value)
    }
}

/**
 * Converts a value to plain data CEL can read: errors and class instances become maps of their own data properties;
 * getters, proxies and methods are skipped because running them would run application code.
 */
export function convertToCelValue (value: unknown): unknown {
    return convertBelowAncestors(value, new Set())
}

/** The call's variables, with the error and the sanitized args converted by {@link convertToCelValue}. */
export function buildCelCallVariables (ctx: InvestigationContext, sanitizedArgs: unknown[]): CelCallVariables {
    return {
        error: convertToCelValue(ctx.error),
        args: sanitizedArgs.map(convertToCelValue),
        methodName: ctx.methodName,
        methodMetadata: ctx.methodMetadata,
        timing: ctx.timing,
    }
}
