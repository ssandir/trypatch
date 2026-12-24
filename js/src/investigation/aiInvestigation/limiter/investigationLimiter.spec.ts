import { TrypatchConfigError, TrypatchLimitedError } from '../../../errors'
import { validateAiInvestigationOptions } from '../options/validateOptions'
import { InvestigationLimiter } from './investigationLimiter'
import type { InvestigationLimiterLike } from './types'

// Holds a task open until the test opens the gate.
function gate (): { wait: () => Promise<void>, open: () => void } {
    const target = new EventTarget()
    return {
        wait: () => new Promise(resolve => {
            target.addEventListener('open', () => {
                resolve()
            }, { once: true })
        }),
        open: () => target.dispatchEvent(new Event('open')),
    }
}

// p-queue starts the next task in a microtask, which Jest's fake timers would otherwise hold back.
function useFakeTimersKeepingMicrotasks (): void {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] })
}

describe('InvestigationLimiter', () => {
    afterEach(() => {
        jest.useRealTimers()
    })

    it.each([
        [{}],
        [{ maxConcurrent: 0 }],
        [{ maxPerMinute: 1.5 }],
        [{ maxConcurrent: 2, maxPerMinute: -1 }],
        [{ maxConcurrent: 1, maxWaitMs: 0 }],
        [{ maxConcurrent: 1, maxWaitMs: 2 ** 31 }],
        [{ maxConcurrent: 1, waitForFreeSlot: false, maxWaitMs: 1_000 }],
    ])('should reject %j at construction', (options) => {
        expect(() => new InvestigationLimiter(options)).toThrow(TrypatchConfigError)
    })

    it('should reject a limiter without a run function when the decorator is applied', () => {
        // Stands in for a JavaScript caller, which the type would otherwise stop.
        const limiter = { run: 'later' } as unknown as InvestigationLimiterLike

        expect(() => validateAiInvestigationOptions({
            investigationProvider: { provider: 'openai', apiKey: 'test-key' },
            limiter,
        })).toThrow(TrypatchConfigError)
    })

    describe('waiting for a free slot', () => {
        it('should start a task past maxConcurrent once a running task settles', async () => {
            const limiter = new InvestigationLimiter({ maxConcurrent: 1 })
            const first = gate()
            const second = jest.fn(() => Promise.resolve('second'))

            const running = limiter.run(async () => {
                await first.wait()
                throw new Error('provider down')
            })
            const waiting = limiter.run(second)
            await new Promise(setImmediate)
            expect(second).not.toHaveBeenCalled()

            first.open()
            await expect(running).rejects.toThrow('provider down')
            await expect(waiting).resolves.toBe('second')
        })

        it('should start a task past maxPerMinute once the oldest start leaves the 60-second window', async () => {
            useFakeTimersKeepingMicrotasks()
            const limiter = new InvestigationLimiter({ maxPerMinute: 1 })
            const second = jest.fn(() => Promise.resolve('second'))

            await limiter.run(() => Promise.resolve('first'))
            const waiting = limiter.run(second)
            await jest.advanceTimersByTimeAsync(30_000)
            expect(second).not.toHaveBeenCalled()

            await jest.advanceTimersByTimeAsync(30_000)
            await expect(waiting).resolves.toBe('second')
        })

        it('should skip a task that finds no free slot within maxWaitMs', async () => {
            useFakeTimersKeepingMicrotasks()
            const limiter = new InvestigationLimiter({ maxConcurrent: 1, maxWaitMs: 1_000 })
            const first = gate()
            const skipped = jest.fn(() => Promise.resolve())

            const running = limiter.run(() => first.wait())
            await Promise.all([
                expect(limiter.run(skipped)).rejects.toThrow(new TrypatchLimitedError('No free limiter slot within 1000ms')),
                jest.advanceTimersByTimeAsync(1_000),
            ])

            first.open()
            await running
            expect(skipped).not.toHaveBeenCalled()
        })

        it('should keep a running task\'s slot past maxWaitMs and its signal\'s abort', async () => {
            useFakeTimersKeepingMicrotasks()
            const limiter = new InvestigationLimiter({ maxConcurrent: 1, maxWaitMs: 1_000 })
            const first = gate()
            const controller = new AbortController()
            const second = jest.fn(() => Promise.resolve('second'))

            const running = limiter.run(() => first.wait(), controller.signal)
            await jest.advanceTimersByTimeAsync(2_000)
            controller.abort(new Error('cancelled'))
            const waiting = limiter.run(second)
            await jest.advanceTimersByTimeAsync(500)
            expect(second).not.toHaveBeenCalled()

            first.open()
            await expect(running).resolves.toBeUndefined()
            await expect(waiting).resolves.toBe('second')
        })

        it('should stop waiting with the signal\'s reason once it aborts, and never run the task', async () => {
            const limiter = new InvestigationLimiter({ maxConcurrent: 1 })
            const first = gate()
            const controller = new AbortController()
            const reason = new Error('cancelled')
            const abandoned = jest.fn(() => Promise.resolve())

            const running = limiter.run(() => first.wait())
            const waiting = limiter.run(abandoned, controller.signal)
            controller.abort(reason)
            await expect(waiting).rejects.toBe(reason)

            first.open()
            await running
            await expect(limiter.run(() => Promise.resolve('next'))).resolves.toBe('next')
            expect(abandoned).not.toHaveBeenCalled()
        })

        it('should reject a task whose signal already aborted without running it', async () => {
            const limiter = new InvestigationLimiter({ maxConcurrent: 1 })
            const reason = new Error('cancelled')
            const task = jest.fn(() => Promise.resolve())

            await expect(limiter.run(task, AbortSignal.abort(reason))).rejects.toBe(reason)
            expect(task).not.toHaveBeenCalled()
        })
    })

    describe('with waitForFreeSlot: false', () => {
        it('should reject tasks past maxConcurrent without running them, and free the slot once a task settles', async () => {
            const limiter = new InvestigationLimiter({ maxConcurrent: 1, waitForFreeSlot: false })
            const first = gate()
            const skipped = jest.fn(() => Promise.resolve())

            const running = limiter.run(async () => {
                await first.wait()
                throw new Error('provider down')
            })
            await expect(limiter.run(skipped)).rejects.toThrow(new TrypatchLimitedError('No free limiter slot, maxConcurrent of 1 reached'))
            expect(skipped).not.toHaveBeenCalled()

            first.open()
            await expect(running).rejects.toThrow('provider down')
            await expect(limiter.run(() => Promise.resolve('ok'))).resolves.toBe('ok')
        })

        it('should reject tasks past maxPerMinute until the oldest start leaves the 60-second window', async () => {
            jest.useFakeTimers()
            const limiter = new InvestigationLimiter({ maxPerMinute: 2, waitForFreeSlot: false })
            const run = (): Promise<string> => limiter.run(() => Promise.resolve('ok'))

            await run()
            jest.advanceTimersByTime(30_000)
            await run()
            await expect(run()).rejects.toThrow(new TrypatchLimitedError('No free limiter slot, maxPerMinute of 2 reached'))

            jest.advanceTimersByTime(30_000)
            await expect(run()).resolves.toBe('ok')
            await expect(run()).rejects.toThrow(TrypatchLimitedError)
        })
    })
})
