import { TrypatchConfigError, TrypatchLimitedError } from '../../../errors'
import type { InvestigationLimiterLike, InvestigationLimiterOptions } from './types'

const WINDOW_MS = 60_000

function assertPositiveInteger (value: number | undefined, name: string): void {
    if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
        throw new TrypatchConfigError(`InvestigationLimiter ${name} must be a positive integer, got ${value}`)
    }
}

/**
 * In-process limiter for {@link AiInvestigationOptions.limiter}. Each instance keeps its own counts and decorators given the
 * same instance share its limits.
 * @group Options
 */
export class InvestigationLimiter implements InvestigationLimiterLike {
    private readonly maxConcurrent: number | undefined
    private readonly maxPerMinute: number | undefined
    private inFlight = 0
    private readonly startsInLastMinute: number[] = []

    /** Throws {@link TrypatchConfigError} unless at least one limit is set and every limit is a positive integer. */
    constructor (options: InvestigationLimiterOptions) {
        if (options.maxConcurrent === undefined && options.maxPerMinute === undefined) {
            throw new TrypatchConfigError('InvestigationLimiter needs maxConcurrent, maxPerMinute or both')
        }
        assertPositiveInteger(options.maxConcurrent, 'maxConcurrent')
        assertPositiveInteger(options.maxPerMinute, 'maxPerMinute')
        this.maxConcurrent = options.maxConcurrent
        this.maxPerMinute = options.maxPerMinute
    }

    /** Runs `task` in a free slot and returns its result, or rejects with {@link TrypatchLimitedError} at once, without waiting, when a limit is reached. */
    async run<Result> (task: () => Promise<Result>): Promise<Result> {
        const now = performance.now()
        while ((this.startsInLastMinute[0] ?? Infinity) <= now - WINDOW_MS) {
            this.startsInLastMinute.shift()
        }

        const reachedLimit = this.reachedLimit()
        if (reachedLimit !== undefined) {
            throw new TrypatchLimitedError(`No free limiter slot, ${reachedLimit} reached`)
        }

        this.inFlight++
        // Without a per-minute limit nothing reads the start times, so they'd only pile up.
        if (this.maxPerMinute !== undefined) {
            this.startsInLastMinute.push(now)
        }
        try {
            return await task()
        } finally {
            this.inFlight--
        }
    }

    private reachedLimit (): string | undefined {
        if (this.maxConcurrent !== undefined && this.inFlight >= this.maxConcurrent) {
            return `maxConcurrent of ${this.maxConcurrent}`
        }
        if (this.maxPerMinute !== undefined && this.startsInLastMinute.length >= this.maxPerMinute) {
            return `maxPerMinute of ${this.maxPerMinute}`
        }
        return undefined
    }
}
