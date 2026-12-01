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

describe('InvestigationLimiter', () => {
    afterEach(() => {
        jest.useRealTimers()
    })

    it.each([
        [{}],
        [{ maxConcurrent: 0 }],
        [{ maxPerMinute: 1.5 }],
        [{ maxConcurrent: 2, maxPerMinute: -1 }],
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

    it('should reject tasks past maxConcurrent without running them, and free the slot once a task settles', async () => {
        const limiter = new InvestigationLimiter({ maxConcurrent: 1 })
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
        const limiter = new InvestigationLimiter({ maxPerMinute: 2 })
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
