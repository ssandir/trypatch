/**
 * A limiter had no free slot, so the work it guards didn't run. {@link InvestigationLimiter.run} throws it, and a custom
 * {@link InvestigationLimiterLike} throws it to skip an investigation.
 * @group Errors
 */
export class TrypatchLimitedError extends Error {
    constructor (message = 'No free limiter slot', options?: ErrorOptions) {
        super(message, options)
        this.name = 'TrypatchLimitedError'
    }
}
