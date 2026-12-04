import { parse, stringify } from 'devalue'
import type { CelCallVariables } from '../../../cel'
import type { MemoryEntry } from '../types'
import type { CompiledExpressionCache } from './compiledExpressionCache'
import { STORED_ENTRIES_VERSION, storedEntriesSchema, type StoredCall, type StoredEntries } from './schema'

// Rebuilt rather than spread, since a missing className must stay absent rather than become `undefined`.
function toCelVariables ({ error, args, methodName, methodMetadata, timing }: StoredCall): CelCallVariables {
    const { className, ...flags } = methodMetadata
    return { error, args, methodName, methodMetadata: className === undefined ? flags : { ...flags, className }, timing }
}

/** Serializes entries to the one string a store keeps per namespace; `devalue` keeps dates, bigints and bytes in calls intact. */
export function stringifyStoredEntries (entries: MemoryEntry[]): string {
    return stringify({
        version: STORED_ENTRIES_VERSION,
        entries: entries.map(entry => ({ ...entry, matcher: entry.matcher.source, builder: entry.builder.source })),
    } satisfies StoredEntries)
}

/** Parses a stored value back into entries; throws when it isn't one this version wrote or an expression no longer compiles. */
export function parseStoredEntries (value: string, expressions: CompiledExpressionCache): MemoryEntry[] {
    const { entries } = storedEntriesSchema.parse(parse(value))
    return entries.map(entry => ({
        ...entry,
        matcher: expressions.matcher(entry.matcher),
        builder: expressions.builder(entry.builder),
        firstCall: toCelVariables(entry.firstCall),
        nonMatchingCalls: entry.nonMatchingCalls.map(toCelVariables),
        failedCalls: entry.failedCalls.map(failedCall => ({ ...failedCall, call: toCelVariables(failedCall.call) })),
    }))
}
