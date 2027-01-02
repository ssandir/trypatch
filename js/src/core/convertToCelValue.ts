import { types } from 'node:util'

// The core can't read JSON nested deeper than 128 levels, and this leaves room for what's around the value.
const MAX_NESTING_DEPTH = 20
const MAX_CONVERTED_VALUES = 100_000

type Conversion = {
    /** The values on the current path, so a cycle becomes `null` but a value shared by two arguments doesn't. */
    ancestors: Set<object>
    maxNestingDepth: number
    convertedValues: number
}

// An error's `message`, `cause` and `errors` are non-enumerable own properties; `stack` changes with every deploy.
function ownKeysToConvert (value: object): string[] {
    return value instanceof Error
        ? Object.getOwnPropertyNames(value).filter(key => key !== 'stack')
        : Object.keys(value)
}

function convertDataProperties (value: object, conversion: Conversion): Record<string, unknown> {
    const converted: Record<string, unknown> = value instanceof Error ? { name: value.name } : {}
    for (const key of ownKeysToConvert(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key)
        if (descriptor && 'value' in descriptor && descriptor.value !== undefined && typeof descriptor.value !== 'function') {
            converted[key] = convertBelowAncestors(descriptor.value, conversion)
        }
    }
    return converted
}

function convertBelowAncestors (value: unknown, conversion: Conversion): unknown {
    const { ancestors, maxNestingDepth } = conversion
    conversion.convertedValues++
    if (conversion.convertedValues > MAX_CONVERTED_VALUES || value === undefined || typeof value === 'function' || typeof value === 'symbol') {
        return null
    }
    if (value === null || typeof value !== 'object' || value instanceof Date || value instanceof Uint8Array) {
        return value
    }
    // Proxy traps are application code, like getters.
    if (ancestors.size >= maxNestingDepth || ancestors.has(value) || types.isProxy(value)) {
        return null
    }

    ancestors.add(value)
    try {
        const convertItem = (item: unknown): unknown => convertBelowAncestors(item, conversion)
        if (Array.isArray(value)) {
            return value.map(convertItem)
        }
        if (types.isSet(value)) {
            return Array.from(Set.prototype.values.call(value), convertItem)
        }
        if (types.isMap(value)) {
            return Object.fromEntries(Array.from(Map.prototype.entries.call(value), ([key, entry]) => [String(key), convertItem(entry)]))
        }
        return convertDataProperties(value, conversion)
    } finally {
        ancestors.delete(value)
    }
}

/**
 * Converts a value to plain data CEL can read: errors and class instances become maps of their own data properties;
 * getters, proxies and methods are skipped because running them would run application code. What's nested too deep is `null`.
 */
export function convertToCelValue (value: unknown): unknown {
    // Objects that list each other can be millions of values. Less deep, all of a list stays readable, not only its start.
    for (let maxNestingDepth = MAX_NESTING_DEPTH; maxNestingDepth > 0; maxNestingDepth--) {
        const conversion: Conversion = { ancestors: new Set(), maxNestingDepth, convertedValues: 0 }
        const converted = convertBelowAncestors(value, conversion)
        if (conversion.convertedValues <= MAX_CONVERTED_VALUES) return converted
    }
    return null
}
