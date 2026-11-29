/**
 * Limits for an {@link InvestigationLimiter}; set at least one.
 * @group Options
 */
export type InvestigationLimiterOptions = {
    /** Most tasks running at once. */
    maxConcurrent?: number
    /** Most tasks started in any 60-second window. */
    maxPerMinute?: number
}

/**
 * What {@link AiInvestigationOptions.limiter} accepts: an {@link InvestigationLimiter}, or your own implementation,
 * e.g. one whose counts are shared across processes.
 * @group Options
 */
export type InvestigationLimiterLike = {
    /**
     * Runs `task` and returns its result, or rejects with {@link TrypatchLimitedError} without running it when the limit
     * is reached. For an investigation, `task` is the provider call, and that rejection skips the investigation.
     */
    run: <Result>(task: () => Promise<Result>) => Promise<Result>
}
