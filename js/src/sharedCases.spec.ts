import { z } from 'zod/v4'
import { TrypatchFatalError } from './errors'
import { defineTool, type Tool } from './investigation/aiInvestigation/tools'
import { scriptedProvider, type ProviderName } from './test/scriptedProvider'
import { readDecoratedFunction, readSharedCases, type ExpectedCallEnd, type SharedCase, type SharedCustomError, type SharedTool, type ToolResult } from './test/sharedCases'
import { trypatch } from './trypatch'
import type { CustomErrorDefinition, ResolvedOutcome } from './types'

class HttpError extends Error {
    constructor (properties: Record<string, unknown>) {
        super('Request failed')
        Object.assign(this, properties)
    }
}

class ToolFailure extends Error {
    override readonly name = 'ToolFailure'
}

const storedExpressionsSchema = z.object({ matcher: z.string(), builder: z.record(z.string(), z.unknown()) })
const storedMemorySchema = z.object({
    entries: z.array(storedExpressionsSchema.extend({ confirmations: z.number(), nonMatchingCalls: z.array(z.unknown()) })),
    failedEntries: z.array(storedExpressionsSchema.extend({ failure: z.object({ type: z.enum(['builderFailed', 'resultToolFailed']) }) })),
})

describe('shared cases', () => {
    const decoratedFunction = readDecoratedFunction()
    const sharedCases = readSharedCases()

    function toCustomErrorDefinition ({ name, description, errorParameterSchema, propagate }: SharedCustomError): CustomErrorDefinition {
        return {
            name,
            description,
            errorParameterSchema,
            propagate,
            errorConstructor: class extends Error {
                override readonly name = name

                constructor (readonly parameter: unknown) {
                    super()
                }
            },
        }
    }

    function returnOrThrow (result: ToolResult | undefined): unknown {
        if (result === undefined) throw new Error('The case has no result for this tool')
        if ('throws' in result) throw new ToolFailure(result.throws)
        if ('throwsFatalError' in result) throw new TrypatchFatalError(result.throwsFatalError)
        return result.returns
    }

    function describeStoredMemory (storedValue: string | undefined): SharedCase['expected']['memory'] {
        if (storedValue === undefined) return { entries: [], failedEntries: [] }
        const { entries, failedEntries } = storedMemorySchema.parse(JSON.parse(storedValue))
        return {
            entries: entries.map(({ nonMatchingCalls, ...entry }) => ({ ...entry, nonMatchingCalls: nonMatchingCalls.length })),
            failedEntries: failedEntries.map(({ failure, ...entry }) => ({ ...entry, failure: failure.type })),
        }
    }

    async function runCase ({ options, toolResults, calls, providerReplies, expected }: SharedCase, provider: ProviderName): Promise<unknown> {
        const { config, requestBodies } = scriptedProvider(provider, providerReplies)
        const toolRuns: { tool: string, input: unknown }[] = []
        const memoryStore = new Map<string, string>()
        let reportedOutcome: ResolvedOutcome | undefined

        function toTool ({ results, ...definition }: SharedTool): Tool {
            const scriptedResults = toolResults[definition.name] ?? results
            let earlierRuns = 0
            return defineTool({
                ...definition,
                execute: (input: unknown): unknown => {
                    toolRuns.push({ tool: definition.name, input })
                    return returnOrThrow(scriptedResults[earlierRuns++] ?? scriptedResults.at(-1))
                },
            })
        }

        class PricingService {
            constructor (private readonly error: Error) {}

            @trypatch({
                aiInvestigation: {
                    resultSchema: decoratedFunction.resultSchema,
                    investigationTools: decoratedFunction.investigationTools.map(toTool),
                    resultTools: decoratedFunction.resultTools.map(toTool),
                    customErrors: decoratedFunction.customErrors.map(toCustomErrorDefinition),
                    onAiInvestigationEnd: (_ctx, outcome): void => {
                        reportedOutcome = outcome
                    },
                    investigationProvider: { ...config, ...options.investigationProvider },
                    ...options.investigationBehavior && { investigationBehavior: options.investigationBehavior },
                    ...options.redactConfig && { redactConfig: options.redactConfig },
                    ...options.memory && {
                        memory: {
                            ...options.memory,
                            namespace: 'getQuote',
                            store: {
                                get: key => Promise.resolve(memoryStore.get(key)),
                                set: (key, value) => Promise.resolve(memoryStore.set(key, value)),
                            },
                        },
                    },
                },
            })
            async getQuote (_order: Record<string, unknown>): Promise<unknown> {
                return await Promise.reject(this.error)
            }
        }

        const callEnds: unknown[] = []
        for (const { order, error } of calls) {
            reportedOutcome = undefined
            const originalError = new HttpError(error)
            const end = await new PricingService(originalError).getQuote(order).then(
                returns => ({ returns }),
                (thrown: unknown) => ({ throws: thrown === originalError ? 'originalError' : thrown }),
            )
            callEnds.push({ ...end, outcome: reportedOutcome ?? null })
        }

        return {
            callEnds,
            providerRequests: requestBodies.length,
            toolRuns,
            sentAlthoughForbidden: expected.neverSentToProvider.filter(text => requestBodies.some(body => body.includes(text))),
            memory: options.memory && describeStoredMemory([...memoryStore.values()][0]),
        }
    }

    function toExpectedCallEnd ({ outcome, ...end }: ExpectedCallEnd): unknown {
        return {
            ...'throws' in end && end.throws !== 'originalError' ? { throws: expect.objectContaining(end.throws) } : end,
            outcome: outcome && expect.objectContaining(outcome.type === 'error' ? { ...outcome, error: expect.objectContaining(outcome.error) } : outcome),
        }
    }

    async function expectCaseToHold (sharedCase: SharedCase, provider: ProviderName): Promise<void> {
        const { calls, expected: { providerRequests, toolRuns, memory } } = sharedCase
        expect(await runCase(sharedCase, provider)).toEqual({
            callEnds: calls.map(call => toExpectedCallEnd(call.expected)),
            providerRequests,
            toolRuns,
            sentAlthoughForbidden: [],
            memory,
        })
    }

    describe.each(['claude', 'openai', 'openai-compatible'] as const)('with %s', (provider) => {
        it.each(sharedCases)('$name', async (sharedCase) => {
            await expectCaseToHold(sharedCase, provider)
        })
    })
})
