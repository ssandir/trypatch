import { types } from 'node:util'
import { formatForLLM } from '../investigation/aiInvestigation/prompt/formatForLLM'
import { convertToCelValue } from './convertToCelValue'

/**
 * Converts a tool's output to JSON data for the core, as `JSON.stringify` would, `toJSON` included. Values that JSON loses
 * or rejects are kept: a date or bytes as the `$trypatch` object the core knows, others as plain data or text.
 */
export function convertToCoreValue (value: unknown): unknown {
    let json: string | undefined
    try {
        json = JSON.stringify(value, keepValueJsonLacks)
    } catch {
        // Such as for objects that point back at each other.
        return formatForLLM(value)
    }
    return json === undefined ? null : JSON.parse(json)
}

function keepValueJsonLacks (this: Record<string, unknown>, key: string, value: unknown): unknown {
    // `value` already went through `toJSON`, which makes a date a text.
    const original = this[key]
    if (types.isDate(original)) {
        return Number.isNaN(original.getTime()) ? null : { $trypatch: { timestamp: original.toISOString() } }
    }
    if (types.isUint8Array(original)) {
        return { $trypatch: { bytes: Buffer.from(original).toString('base64') } }
    }
    if (typeof value === 'bigint') {
        const number = Number(value)
        return Number.isSafeInteger(number) ? number : String(value)
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
        return String(value)
    }
    if (types.isMap(value) || types.isSet(value) || types.isNativeError(value)) {
        return convertToCelValue(value)
    }
    return value
}
