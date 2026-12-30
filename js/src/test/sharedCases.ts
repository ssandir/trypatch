import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod/v4'

const SPEC_FOLDER = join(__dirname, '../../../spec')

const jsonObjectSchema = z.record(z.string(), z.unknown())

const toolResultSchema = z.union([
    z.strictObject({ returns: z.unknown() }),
    z.strictObject({ throws: z.string() }),
    z.strictObject({ throwsFatalError: z.string() }),
])
export type ToolResult = z.infer<typeof toolResultSchema>

const toolSchema = z.strictObject({
    name: z.string(),
    description: z.string(),
    parameters: z.looseObject({ type: z.literal('object') }),
    results: z.array(toolResultSchema),
})
export type SharedTool = z.infer<typeof toolSchema>

const customErrorSchema = z.strictObject({
    name: z.string(),
    description: z.string(),
    errorParameterSchema: jsonObjectSchema.optional(),
    propagate: z.boolean(),
})
export type SharedCustomError = z.infer<typeof customErrorSchema>

const decoratedFunctionSchema = z.strictObject({
    resultSchema: jsonObjectSchema,
    investigationTools: z.array(toolSchema),
    resultTools: z.array(toolSchema),
    customErrors: z.array(customErrorSchema),
})

export const providerReplySchema = z.union([
    z.strictObject({ answer: jsonObjectSchema }),
    z.strictObject({ text: z.string() }),
    z.strictObject({ toolCalls: z.array(z.strictObject({ name: z.string(), input: jsonObjectSchema })) }),
    z.strictObject({ httpError: z.strictObject({ status: z.number(), headers: z.record(z.string(), z.string()), body: z.string() }) }),
])
export type ProviderReply = z.infer<typeof providerReplySchema>

const expectedErrorSchema = z.strictObject({
    name: z.string().optional(),
    message: z.string().optional(),
    parameter: jsonObjectSchema.optional(),
})

const outcomeSourceSchema = z.enum(['investigation', 'memoryConfirmation', 'memory'])
const expectedOutcomeSchema = z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('result'), source: outcomeSourceSchema }),
    z.strictObject({ type: z.literal('error'), source: outcomeSourceSchema, error: expectedErrorSchema }),
]).nullable()

const expectedCallEndSchema = z.union([
    z.strictObject({ returns: z.unknown(), outcome: expectedOutcomeSchema }),
    z.strictObject({ throws: z.union([z.literal('originalError'), expectedErrorSchema]), outcome: expectedOutcomeSchema }),
])
export type ExpectedCallEnd = z.infer<typeof expectedCallEndSchema>

const expressionsSchema = z.strictObject({ matcher: z.string(), builder: jsonObjectSchema })

const sharedCaseSchema = z.strictObject({
    name: z.string(),
    options: z.strictObject({
        investigationProvider: z.strictObject({ maxToolIterations: z.number() }).optional(),
        investigationBehavior: z.strictObject({ allowDirectResultCreation: z.boolean() }).optional(),
        redactConfig: z.strictObject({ terms: z.array(z.string()) }).optional(),
        memory: z.strictObject({ confirmationsRequired: z.number() }).optional(),
    }).default({}),
    toolResults: z.record(z.string(), z.array(toolResultSchema)).default({}),
    calls: z.array(z.strictObject({
        order: jsonObjectSchema,
        error: jsonObjectSchema,
        expected: expectedCallEndSchema,
    })),
    providerReplies: z.array(providerReplySchema),
    expected: z.strictObject({
        providerRequests: z.number(),
        toolRuns: z.array(z.strictObject({ tool: z.string(), input: jsonObjectSchema })),
        neverSentToProvider: z.array(z.string()).default([]),
        memory: z.strictObject({
            entries: z.array(expressionsSchema.extend({ confirmations: z.number(), nonMatchingCalls: z.number() })),
            failedEntries: z.array(expressionsSchema.extend({ failure: z.enum(['builderFailed', 'resultToolFailed']) })),
        }).optional(),
    }),
})
export type SharedCase = z.infer<typeof sharedCaseSchema>

function readSpecFile (path: string): unknown {
    // Expressions name the call's argument differently in every language.
    return JSON.parse(readFileSync(join(SPEC_FOLDER, path), 'utf8').replaceAll('$ORDER', 'args[0]'))
}

export function readDecoratedFunction (): z.infer<typeof decoratedFunctionSchema> {
    return decoratedFunctionSchema.parse(readSpecFile('decoratedFunction.json'))
}

export function readSharedCases (): SharedCase[] {
    return readdirSync(join(SPEC_FOLDER, 'cases')).flatMap(file => z.array(sharedCaseSchema).parse(readSpecFile(join('cases', file))))
}
