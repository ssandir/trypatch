/**
 * Limits for an {@link InvestigationLimiter}; set at least one.
 * @group Options
 */
export type InvestigationLimiterOptions = {
    /** Most tasks running at once. */
    maxConcurrent?: number
    /** Most tasks started in any 60-second window. */
    maxPerMinute?: number
    /**
     * Whether a task waits for a free slot once a limit is reached, rather than being skipped at once. Set `false` where
     * a caller waits on the decorated method and its original error, right away, beats a recovered value later.
     * @defaultValue `true`
     */
    waitForFreeSlot?: boolean
    /**
     * With {@link waitForFreeSlot}, how long a task may wait for a slot before it's skipped.
     * @defaultValue no limit
     */
    maxWaitMs?: number
}

/**
 * What {@link AiInvestigationOptions.limiter} accepts: an {@link InvestigationLimiter}, or your own implementation,
 * e.g. one whose counts are shared across processes.
 * @group Options
 */
export type InvestigationLimiterLike = {
    /**
     * Runs `task`, the provider call, and returns its result, or rejects with {@link TrypatchLimitedError} without running
     * it to skip the investigation. A limiter that waits for a slot should stop once `signal` aborts and reject with its reason.
     */
    run: <Result>(task: () => Promise<Result>, signal?: AbortSignal) => Promise<Result>
}
