import { z } from 'zod/v4'

// Bumped when the stored shape changes, so an older value is dropped instead of misread.
export const STORED_ENTRIES_VERSION = 1

const storedCallSchema = z.object({
    error: z.unknown(),
    args: z.array(z.unknown()),
    methodName: z.string(),
    methodMetadata: z.object({ className: z.string().optional(), static: z.boolean(), private: z.boolean() }),
    timing: z.object({ startedAt: z.date(), durationMs: z.number() }),
})
export type StoredCall = z.infer<typeof storedCallSchema>

export const storedEntriesSchema = z.object({
    version: z.literal(STORED_ENTRIES_VERSION),
    entries: z.array(z.object({
        id: z.string(),
        matcher: z.string(),
        builder: z.string(),
        confirmations: z.number().int().min(1),
        explanation: z.string(),
        firstCall: storedCallSchema,
        nonMatchingCalls: z.array(storedCallSchema),
    })),
})
export type StoredEntries = z.infer<typeof storedEntriesSchema>
