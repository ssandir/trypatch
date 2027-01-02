import { z } from 'zod/v4'
import { createCoreFunction } from './core/createCoreFunction'
import { TrypatchFatalError } from './errors'
import { CompiledExpressionCache, parseStoredEntries } from './investigation/aiInvestigation/memory/entries/storedEntries'
import { InProcessMemoryStore } from './investigation/aiInvestigation/memory/memoryStore'
import type * as RunAiInvestigationModule from './investigation/aiInvestigation/runAiInvestigation'
import { runAiInvestigationOnCore } from './investigation/aiInvestigation/runAiInvestigationOnCore'
import { defineTool, type Tool } from './investigation/aiInvestigation/tools'
import { scriptedProvider, type ProviderName } from './test/scriptedProvider'
import { readDecoratedFunction, readSharedCases, type ExpectedCallEnd, type SharedCase, type SharedCustomError, type SharedTool, type ToolResult } from './test/sharedCases'
import { trypatch } from './trypatch'
import type { CustomErrorDefinition, ResolvedOutcome } from './types'

// Until the library runs on the core, the cases run on both. This chooses which one answers the next case.
let mockRunsOnCore = false
jest.mock('./investigation/aiInvestigation/runAiInvestigation', () => {
    const { runAiInvestigation } = jest.requireActual<typeof RunAiInvestigationModule>('./investigation/aiInvestigation/runAiInvestigation')
    return {
        runAiInvestigation: async (...args: Parameters<typeof runAiInvestigation>): Promise<unknown> => {
            const [ctx, options, logger, signal] = args
            const memoryStore = options.memory?.store ?? new InProcessMemoryStore()
            return mockRunsOnCore
                ? await runAiInvestigationOnCore(ctx, options, createCoreFunction(options), memoryStore, logger, signal)
                : await runAiInvestigation(...args)
        },
    }
})

// Bugs in the code without the core, not in the cases. `it.failing` fails once a bug is fixed; then remove its name here.
const CASES_FAILING_WITHOUT_CORE = [
    'stops after maxToolIterations tool rounds',
    'hides an email in a tool\'s error',
]

class HttpError extends Error {
    constructor (properties: Record<string, unknown>) {
        super('Request failed')
        Object.assign(this, properties)
    }
}

class ToolFailure extends Error {
    override readonly name = 'ToolFailure'
}

const coreExpressionsSchema = z.object({ matcher: z.string(), builder: z.record(z.string(), z.unknown()) })
const coreMemorySchema = z.object({
    entries: z.array(coreExpressionsSchema.extend({ confirmations: z.number(), nonMatchingCalls: z.array(z.unknown()) })),
    failedEntries: z.array(coreExpressionsSchema.extend({ failure: z.object({ type: z.enum(['builderFailed', 'resultToolFailed']) }) })),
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

    function describeMemoryStoredByCore (storedValue: string): SharedCase['expected']['memory'] {
        const { entries, failedEntries } = coreMemorySchema.parse(JSON.parse(storedValue))
        return {
            entries: entries.map(({ nonMatchingCalls, ...entry }) => ({ ...entry, nonMatchingCalls: nonMatchingCalls.length })),
            failedEntries: failedEntries.map(({ failure, ...entry }) => ({ ...entry, failure: failure.type })),
        }
    }

    function describeStoredMemory (storedValue: string | undefined): SharedCase['expected']['memory'] {
        if (storedValue === undefined) return { entries: [], failedEntries: [] }
        if (mockRunsOnCore) return describeMemoryStoredByCore(storedValue)
        const { entries, failedEntries } = parseStoredEntries(storedValue, new CompiledExpressionCache())
        return {
            entries: entries.map(({ matcher, builder, confirmations, nonMatchingCalls }) => ({
                matcher: matcher.source, builder: builder.source, confirmations, nonMatchingCalls: nonMatchingCalls.length,
            })),
            failedEntries: failedEntries.map(({ matcher, builder, failure }) => ({
                matcher: matcher.source, builder: builder.source, failure: failure.type,
            })),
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
        describe('without the core', () => {
            beforeEach(() => {
                mockRunsOnCore = false
            })

            for (const sharedCase of sharedCases) {
                const itHolds = CASES_FAILING_WITHOUT_CORE.includes(sharedCase.name) ? it.failing : it
                itHolds(sharedCase.name, async () => {
                    await expectCaseToHold(sharedCase, provider)
                })
            }
        })

        describe('on the core', () => {
            beforeEach(() => {
                mockRunsOnCore = true
            })

            it.each(sharedCases)('$name', async (sharedCase) => {
                await expectCaseToHold(sharedCase, provider)
            })
        })
    })
})
