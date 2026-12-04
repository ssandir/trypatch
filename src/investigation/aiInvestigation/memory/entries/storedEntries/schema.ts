import { z } from 'zod/v4'
import { parseBuilderSource } from '../../memorySchema'

// Bumped when the stored shape changes, so an older value is dropped instead of misread.
export const STORED_ENTRIES_VERSION = 2

const storedCallSchema = z.object({
    error: z.unknown(),
    args: z.array(z.unknown()),
    methodName: z.string(),
    methodMetadata: z.object({ className: z.string().optional(), static: z.boolean(), private: z.boolean() }),
    timing: z.object({ startedAt: z.date(), durationMs: z.number() }),
})
export type StoredCall = z.infer<typeof storedCallSchema>

// Checked against the JSON Schema the model writes builders with, so their shape is defined once.
const storedBuilderSchema = z.unknown().transform(value => parseBuilderSource(value))

export const storedEntriesSchema = z.object({
    version: z.literal(STORED_ENTRIES_VERSION),
    entries: z.array(z.object({
        id: z.string(),
        matcher: z.string(),
        builder: storedBuilderSchema,
        confirmations: z.number().int().min(1),
        explanation: z.string(),
        firstCall: storedCallSchema,
        nonMatchingCalls: z.array(storedCallSchema),
        rememberedAt: z.date(),
        lastMatchedAt: z.date(),
    })),
})
export type StoredEntries = z.infer<typeof storedEntriesSchema>
