import { z } from 'zod/v4'
import { createInvestigate } from './createInvestigate'
import { runInvestigation } from './runInvestigation'
import {
    TrypatchCannotDetermineError,
    TrypatchFatalError,
    TrypatchLimitedError,
    TrypatchNoApplicableOutcomeError,
    TrypatchTimeoutError,
    TrypatchUncertainResultError,
} from '../errors'
import { Logger } from '../logger'
import { defineTool } from './aiInvestigation/tools'
import type { InvestigationLimiterLike } from './aiInvestigation/limiter'
import type { InvestigationContext, TrypatchOptions } from '../types'
import { mockMethodDescriptor } from '../test/mockMethodDecoratorContext'
import { mockTimeoutSignal } from '../test/abort'
import { mockOutcomeFromProvider } from '../test/mockOutcomeFromProvider'
import { mockCallTiming } from '../test/mockCallTiming'

async function investigateFailedCall (error: unknown, options: TrypatchOptions<any, any>, logger = new Logger(), args: unknown[] = []): Promise<unknown> {
    return await runInvestigation(error, options, createInvestigate(options, logger), logger, mockMethodDescriptor(), undefined, args, mockCallTiming())
}

describe('runInvestigation', () => {
    afterEach(() => {
        jest.restoreAllMocks()
    })

    describe('runInvestigation', () => {
        const originalError = new Error('original')
        const schema = z.object({
            inStock: z.boolean(),
        })

        it('should return parsed investigation results', async () => {
            mockOutcomeFromProvider({ type: 'result', explanation: 'test explanation', result: { inStock: true } })

            const result = await investigateFailedCall(
                new Error('original'),
                {
                    aiInvestigation: {
                        resultSchema: schema,
                        investigationProvider: {
                            provider: 'openai',
                            apiKey: 'test-key',
                        },
                    },
                },
                new Logger(),
            )

            expect(result).toEqual({ inStock: true })
        })

        it('should log investigation failures and rethrow the original error', async () => {
            const loggerLike = {
                log: jest.fn(),
                info: jest.fn(),
                warn: jest.fn(),
                error: jest.fn(),
                debug: jest.fn(),
            }
            jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('no access', { status: 401 }))

            await expect(investigateFailedCall(
                originalError,
                {
                    aiInvestigation: {
                        resultSchema: z.object({ inStock: z.boolean() }),
                        investigationProvider: {
                            provider: 'openai',
                            apiKey: 'test-key',
                        },
                    },
                },
                new Logger({
                    logger: loggerLike,
                    verbosity: 'high',
                }),
            )).rejects.toBe(originalError)
            expect(loggerLike.error).toHaveBeenCalledWith('[ssandir/trypatch] Investigation failed, rethrowing the original error', expect.any(Error))
        })

        it('should run the provider call through the limiter and skip with a warning once it rejects with TrypatchLimitedError', async () => {
            const loggerLike = {
                log: jest.fn(),
                info: jest.fn(),
                warn: jest.fn(),
                error: jest.fn(),
                debug: jest.fn(),
            }
            const { requestBodies } = mockOutcomeFromProvider({ type: 'result', explanation: 'test explanation', result: { inStock: true } })
            const onAiInvestigationEnd = jest.fn()
            let limiterCalls = 0
            const limiter: InvestigationLimiterLike = {
                run: async (task) => {
                    limiterCalls++
                    if (limiterCalls > 1) {
                        throw new TrypatchLimitedError()
                    }
                    return await task()
                },
            }
            const investigate = (): Promise<unknown> => investigateFailedCall(
                originalError,
                {
                    aiInvestigation: {
                        resultSchema: schema,
                        investigationProvider: { provider: 'openai', apiKey: 'test-key' },
                        limiter,
                        onAiInvestigationEnd,
                    },
                },
                new Logger({ logger: loggerLike, verbosity: 'high' }),
            )

            await expect(investigate()).resolves.toEqual({ inStock: true })
            await expect(investigate()).rejects.toBe(originalError)

            expect(requestBodies).toHaveLength(1)
            expect(onAiInvestigationEnd).toHaveBeenCalledTimes(1)
            expect(loggerLike.warn).toHaveBeenCalledWith(
                '[ssandir/trypatch] Investigation skipped, rethrowing the original error: No free limiter slot',
                expect.any(TrypatchLimitedError),
            )
            expect(loggerLike.error).not.toHaveBeenCalled()
        })

        describe('with a limiter and an aborted signal', () => {
            const reason = new Error('cancelled')
            const investigate = (limiter: InvestigationLimiterLike, signal: AbortSignal): Promise<unknown> => investigateFailedCall(
                originalError,
                {
                    getSignal: () => signal,
                    aiInvestigation: {
                        resultSchema: schema,
                        investigationProvider: { provider: 'openai', apiKey: 'test-key' },
                        limiter,
                    },
                },
                new Logger(),
            )

            it('should pass the call\'s signal to the limiter, so its abort ends a wait for a slot', async () => {
                const { requestBodies } = mockOutcomeFromProvider({ type: 'result', explanation: 'test explanation', result: { inStock: true } })
                const controller = new AbortController()
                const waitingLimiter: InvestigationLimiterLike = {
                    run: (_task, signal) => new Promise<never>((_resolve, reject) => {
                        signal?.addEventListener('abort', () => {
                            reject(reason)
                        }, { once: true })
                        controller.abort(reason)
                    }),
                }

                await expect(investigate(waitingLimiter, controller.signal)).rejects.toBe(reason)
                expect(requestBodies).toHaveLength(0)
            })

            it('should not start the provider call when a limiter runs it after the signal aborted', async () => {
                const { requestBodies } = mockOutcomeFromProvider({ type: 'result', explanation: 'test explanation', result: { inStock: true } })
                const controller = new AbortController()
                const lateLimiter: InvestigationLimiterLike = {
                    run: async (task) => {
                        controller.abort(reason)
                        return await task()
                    },
                }

                await expect(investigate(lateLimiter, controller.signal)).rejects.toBe(reason)
                expect(requestBodies).toHaveLength(0)
            })
        })

        it('should log our own investigation timeout and rethrow the original error', async () => {
            const loggerLike = {
                log: jest.fn(),
                info: jest.fn(),
                warn: jest.fn(),
                error: jest.fn(),
                debug: jest.fn(),
            }
            const timeout = mockTimeoutSignal()

            await expect(investigateFailedCall(
                originalError,
                {
                    getSignal: () => new AbortController().signal,
                    timeoutMs: 20,
                    aiInvestigation: {
                        investigationProvider: {
                            provider: 'openai',
                            apiKey: 'test-key',
                        },
                    },
                },
                new Logger({
                    logger: loggerLike,
                    verbosity: 'high',
                }),
            )).rejects.toBe(originalError)
            expect(timeout).toHaveBeenCalledWith(20)
            expect(loggerLike.error).toHaveBeenCalledWith('[ssandir/trypatch] Investigation failed, rethrowing the original error', expect.any(TrypatchTimeoutError))
        })

        it('should propagate the caller abort reason from an AI investigation instead of logging it', async () => {
            const loggerLike = {
                log: jest.fn(),
                info: jest.fn(),
                warn: jest.fn(),
                error: jest.fn(),
                debug: jest.fn(),
            }
            const controller = new AbortController()
            const reason = new Error('cancelled')
            jest.spyOn(globalThis, 'fetch').mockImplementation(() => {
                controller.abort(reason)
                return new Promise<never>(() => undefined)
            })

            await expect(investigateFailedCall(
                new Error('original'),
                {
                    getSignal: () => controller.signal,
                    aiInvestigation: {
                        investigationProvider: {
                            provider: 'openai',
                            apiKey: 'test-key',
                        },
                    },
                },
                new Logger({
                    logger: loggerLike,
                    verbosity: 'high',
                }),
            )).rejects.toBe(reason)
            expect(loggerLike.error).not.toHaveBeenCalled()
        })

        it('should resolve the signal from the investigation context once and pass it to custom investigate', async () => {
            const controller = new AbortController()
            const signalFactory = jest.fn((ctx: InvestigationContext) => (ctx.args[0] as { signal: AbortSignal }).signal)
            const investigate = jest.fn(() => Promise.resolve('done'))

            await investigateFailedCall(
                new Error('original'),
                { getSignal: signalFactory, customInvestigation: { investigate } },
                new Logger(),
                [{ signal: controller.signal }],
            )

            expect(signalFactory).toHaveBeenCalledTimes(1)
            expect(signalFactory).toHaveBeenCalledWith(expect.objectContaining({ args: [{ signal: controller.signal }] }))
            expect(investigate).toHaveBeenCalledWith(expect.anything(), { signal: expect.any(AbortSignal) })
        })

        it('should call onInvestigationStart with the investigation context before investigating', async () => {
            const calls: string[] = []
            const onInvestigationStart = jest.fn(() => {
                calls.push('start')
            })
            const investigate = jest.fn(() => {
                calls.push('investigate')
                return Promise.resolve('done')
            })

            await investigateFailedCall(
                originalError,
                { onInvestigationStart, deployContext: { commit: '3f2a9c1' }, customInvestigation: { investigate } },
                new Logger(),
                ['arg'],
            )

            expect(onInvestigationStart).toHaveBeenCalledWith(expect.objectContaining({
                error: originalError,
                args: ['arg'],
                deployContext: { commit: '3f2a9c1' },
            }))
            expect(calls).toEqual(['start', 'investigate'])
        })

        it('should skip the investigation, log, and rethrow the original error when onInvestigationStart throws', async () => {
            const loggerLike = {
                log: jest.fn(),
                info: jest.fn(),
                warn: jest.fn(),
                error: jest.fn(),
                debug: jest.fn(),
            }
            const startError = new Error('reporter down')
            const investigate = jest.fn()

            await expect(investigateFailedCall(
                originalError,
                {
                    onInvestigationStart: () => Promise.reject(startError),
                    customInvestigation: { investigate },
                },
                new Logger({
                    logger: loggerLike,
                    verbosity: 'high',
                }),
            )).rejects.toBe(originalError)
            expect(investigate).not.toHaveBeenCalled()
            expect(loggerLike.error).toHaveBeenCalledWith('[ssandir/trypatch] Investigation failed, rethrowing the original error', startError)
        })

        it('should log an error thrown by the signal factory and rethrow the original error', async () => {
            const loggerLike = {
                log: jest.fn(),
                info: jest.fn(),
                warn: jest.fn(),
                error: jest.fn(),
                debug: jest.fn(),
            }
            const investigate = jest.fn(() => Promise.resolve('done'))

            await expect(investigateFailedCall(
                originalError,
                {
                    getSignal: () => {
                        throw new Error('no signal')
                    },
                    customInvestigation: { investigate },
                },
                new Logger({
                    logger: loggerLike,
                    verbosity: 'high',
                }),
            )).rejects.toBe(originalError)
            expect(investigate).not.toHaveBeenCalled()
            expect(loggerLike.error).toHaveBeenCalledWith('[ssandir/trypatch] Investigation failed, rethrowing the original error', expect.objectContaining({ message: 'no signal' }))
        })

        it('should let a TrypatchFatalError propagate instead of the original error', async () => {
            await expect(investigateFailedCall(
                new Error('original'),
                {
                    customInvestigation: {
                        investigate: () => {
                            throw new TrypatchFatalError('misconfigured')
                        },
                    },
                },
                new Logger(),
            )).rejects.toThrow(TrypatchFatalError)
        })

        it('should let a registered custom investigation error propagate instead of the original error', async () => {
            class RetryableError extends Error {}

            await expect(investigateFailedCall(
                new Error('original'),
                {
                    customInvestigation: {
                        investigate: () => {
                            throw new RetryableError('flaky')
                        },
                        customErrors: [{ errorConstructor: RetryableError }],
                    },
                },
                new Logger(),
            )).rejects.toThrow(RetryableError)
        })

        it('should log an unregistered error thrown from a custom investigation and rethrow the original error', async () => {
            const loggerLike = {
                log: jest.fn(),
                info: jest.fn(),
                warn: jest.fn(),
                error: jest.fn(),
                debug: jest.fn(),
            }

            await expect(investigateFailedCall(
                originalError,
                {
                    customInvestigation: {
                        investigate: () => {
                            throw new Error('unregistered')
                        },
                    },
                },
                new Logger({
                    logger: loggerLike,
                    verbosity: 'high',
                }),
            )).rejects.toBe(originalError)
            expect(loggerLike.error).toHaveBeenCalledWith('[ssandir/trypatch] Investigation failed, rethrowing the original error', expect.any(Error))
        })

        it('should let an AI investigation custom error propagate when propagate is true', async () => {
            class RetryableError extends Error {
                constructor (public readonly param: { reason: string }) {
                    super(param.reason)
                }
            }

            mockOutcomeFromProvider({ type: 'error', explanation: 'test explanation', error: 'RetryableError', errorSchema: { reason: 'network blip' } })

            await expect(investigateFailedCall(
                new Error('original'),
                {
                    aiInvestigation: {
                        investigationProvider: {
                            provider: 'openai',
                            apiKey: 'test-key',
                        },
                        customErrors: [{
                            name: 'RetryableError',
                            errorConstructor: RetryableError,
                            errorParameterSchema: z.object({ reason: z.string() }),
                            propagate: true,
                        }],
                    },
                },
                new Logger(),
            )).rejects.toThrow(RetryableError)
        })

        it('should log an AI investigation custom error and rethrow the original error when propagate is not set', async () => {
            class RetryableError extends Error {
                constructor (public readonly param: { reason: string }) {
                    super(param.reason)
                }
            }

            const loggerLike = {
                log: jest.fn(),
                info: jest.fn(),
                warn: jest.fn(),
                error: jest.fn(),
                debug: jest.fn(),
            }
            mockOutcomeFromProvider({ type: 'error', explanation: 'test explanation', error: 'RetryableError', errorSchema: { reason: 'network blip' } })

            await expect(investigateFailedCall(
                originalError,
                {
                    aiInvestigation: {
                        investigationProvider: {
                            provider: 'openai',
                            apiKey: 'test-key',
                        },
                        customErrors: [{
                            name: 'RetryableError',
                            errorConstructor: RetryableError,
                            errorParameterSchema: z.object({ reason: z.string() }),
                        }],
                    },
                },
                new Logger({
                    logger: loggerLike,
                    verbosity: 'high',
                }),
            )).rejects.toBe(originalError)
            expect(loggerLike.error).toHaveBeenCalledWith('[ssandir/trypatch] Investigation failed, rethrowing the original error', expect.any(Error))
        })
        it.each([
            ['cannotDetermine', 'allowCannotDetermine', TrypatchCannotDetermineError],
            ['uncertain', 'allowUncertainResult', TrypatchUncertainResultError],
            ['noApplicableOutcome', 'allowNoApplicableOutcome', TrypatchNoApplicableOutcomeError],
        ] as const)('should log a %s outcome and rethrow the original error by default', async (outcomeType, allowOption, errorClass) => {
            const loggerLike = {
                log: jest.fn(),
                info: jest.fn(),
                warn: jest.fn(),
                error: jest.fn(),
                debug: jest.fn(),
            }
            mockOutcomeFromProvider({ type: outcomeType, explanation: 'test explanation', reason: 'not enough information' })

            await expect(investigateFailedCall(
                originalError,
                {
                    aiInvestigation: {
                        investigationProvider: {
                            provider: 'openai',
                            apiKey: 'test-key',
                        },
                        investigationBehavior: { [allowOption]: true },
                    },
                },
                new Logger({
                    logger: loggerLike,
                    verbosity: 'high',
                }),
            )).rejects.toBe(originalError)
            expect(loggerLike.error).toHaveBeenCalledWith('[ssandir/trypatch] Investigation failed, rethrowing the original error', expect.any(errorClass))
        })

        it('should abort the signal passed to custom investigate when the caller aborts', async () => {
            const controller = new AbortController()
            const investigate = jest.fn((_ctx: unknown, _options: { signal: AbortSignal }) => Promise.resolve('done'))

            await investigateFailedCall(originalError, { getSignal: () => controller.signal, customInvestigation: { investigate } })
            controller.abort()

            expect(investigate.mock.calls[0]?.[1].signal.aborted).toBe(true)
        })

        it('should not call the AI provider when the signal is already aborted', async () => {
            const { requestBodies } = mockOutcomeFromProvider({ type: 'result', explanation: 'test explanation', result: 'unused' })

            await expect(investigateFailedCall(originalError, {
                getSignal: () => AbortSignal.abort(new Error('cancelled')),
                aiInvestigation: { investigationProvider: { provider: 'openai', apiKey: 'test-key' } },
            })).rejects.toThrow('cancelled')
            expect(requestBodies).toHaveLength(0)
        })

        it('should run result tools under the investigation timeoutMs', async () => {
            mockOutcomeFromProvider({ type: 'resultTool', explanation: 'test explanation', toolName: 'submit', input: {} })
            const timeoutController = new AbortController()
            const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(timeoutController.signal)
            let resultToolSignal: AbortSignal | undefined

            await investigateFailedCall(originalError, {
                timeoutMs: 20,
                aiInvestigation: {
                    investigationProvider: { provider: 'openai', apiKey: 'test-key' },
                    resultTools: [defineTool({
                        name: 'submit',
                        description: 'Submit the result',
                        execute: (_input, _context, { signal }) => {
                            resultToolSignal = signal
                            return 'submitted'
                        },
                    })],
                },
            })
            timeoutController.abort()

            expect(timeout).toHaveBeenCalledWith(20)
            expect(resultToolSignal?.aborted).toBe(true)
        })
    })
})
