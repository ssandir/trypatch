import PQueue from 'p-queue'
import { followSignalAndTimeout } from '../../../abort/followSignalAndTimeout'
import { TrypatchConfigError, TrypatchLimitedError } from '../../../errors'
import type { InvestigationLimiterLike, InvestigationLimiterOptions } from './types'

const WINDOW_MS = 60_000
// Node's setTimeout fires almost at once for longer delays.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

type Limits = {
    maxConcurrent: number | undefined
    maxPerMinute: number | undefined
}

function assertPositiveInteger (value: number | undefined, name: string): void {
    if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
        throw new TrypatchConfigError(`InvestigationLimiter ${name} must be a positive integer, got ${value}`)
    }
}

function validateLimiterOptions (options: InvestigationLimiterOptions): void {
    if (options.maxConcurrent === undefined && options.maxPerMinute === undefined) {
        throw new TrypatchConfigError('InvestigationLimiter needs maxConcurrent, maxPerMinute or both')
    }
    assertPositiveInteger(options.maxConcurrent, 'maxConcurrent')
    assertPositiveInteger(options.maxPerMinute, 'maxPerMinute')
    assertPositiveInteger(options.maxWaitMs, 'maxWaitMs')
    if (options.maxWaitMs !== undefined && options.maxWaitMs > MAX_TIMER_DELAY_MS) {
        throw new TrypatchConfigError(`InvestigationLimiter maxWaitMs must be at most ${MAX_TIMER_DELAY_MS}, got ${options.maxWaitMs}`)
    }
    if (options.maxWaitMs !== undefined && options.waitForFreeSlot === false) {
        throw new TrypatchConfigError('InvestigationLimiter maxWaitMs only applies with waitForFreeSlot')
    }
}

// Keeps its own counts because p-queue can't tell whether a task would start right away when no task is waiting yet.
class SkippingLimiter implements InvestigationLimiterLike {
    private inFlight = 0
    private readonly startsInLastMinute: number[] = []

    constructor (private readonly limits: Limits) {}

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
        if (this.limits.maxPerMinute !== undefined) {
            this.startsInLastMinute.push(now)
        }
        try {
            return await task()
        } finally {
            this.inFlight--
        }
    }

    private reachedLimit (): string | undefined {
        if (this.limits.maxConcurrent !== undefined && this.inFlight >= this.limits.maxConcurrent) {
            return `maxConcurrent of ${this.limits.maxConcurrent}`
        }
        if (this.limits.maxPerMinute !== undefined && this.startsInLastMinute.length >= this.limits.maxPerMinute) {
            return `maxPerMinute of ${this.limits.maxPerMinute}`
        }
        return undefined
    }
}

class WaitingLimiter implements InvestigationLimiterLike {
    private readonly queue: PQueue

    constructor ({ maxConcurrent, maxPerMinute }: Limits, private readonly maxWaitMs: number | undefined) {
        this.queue = new PQueue({
            concurrency: maxConcurrent ?? Infinity,
            ...(maxPerMinute === undefined ? {} : { intervalCap: maxPerMinute, interval: WINDOW_MS, strict: true }),
        })
    }

    async run<Result> (task: () => Promise<Result>, signal?: AbortSignal): Promise<Result> {
        const boundedWait = followSignalAndTimeout(signal, {
            ms: this.maxWaitMs,
            reason: () => new TrypatchLimitedError(`No free limiter slot within ${this.maxWaitMs}ms`),
        })

        try {
            // p-queue frees the slot of a running task whose signal aborts, so the signal it gets only covers the wait.
            return await this.queue.add(async () => {
                boundedWait.detach()
                return await task()
            }, { signal: boundedWait.signal })
        } finally {
            boundedWait.detach()
        }
    }
}

/**
 * In-process limiter for {@link AiInvestigationOptions.limiter}. Each instance keeps its own counts and decorators given the
 * same instance share its limits.
 * @group Options
 */
export class InvestigationLimiter implements InvestigationLimiterLike {
    private readonly waitingOrSkippingLimiter: InvestigationLimiterLike

    /**
     * Throws {@link TrypatchConfigError} unless at least one limit is set, every number is a positive integer, and
     * `maxWaitMs` comes with waiting.
     */
    constructor (options: InvestigationLimiterOptions) {
        validateLimiterOptions(options)
        const limits = { maxConcurrent: options.maxConcurrent, maxPerMinute: options.maxPerMinute }
        this.waitingOrSkippingLimiter = options.waitForFreeSlot === false
            ? new SkippingLimiter(limits)
            : new WaitingLimiter(limits, options.maxWaitMs)
    }

    /**
     * Runs `task` once a slot is free and returns its result. Rejects with {@link TrypatchLimitedError}, without running
     * it, when no slot frees within `maxWaitMs` (at once with `waitForFreeSlot: false`), or with `signal`'s reason once it aborts.
     */
    async run<Result> (task: () => Promise<Result>, signal?: AbortSignal): Promise<Result> {
        return await this.waitingOrSkippingLimiter.run(task, signal)
    }
}
