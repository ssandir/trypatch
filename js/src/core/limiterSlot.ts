import type { InvestigationLimiterLike } from '../investigation/aiInvestigation/limiter'

/** Holds a limiter's slot between two steps, although a limiter only knows tasks: the task it runs ends with `release`. */
export class LimiterSlot {
    private endTask: (() => void) | undefined
    private limiterFinished: Promise<void> | undefined

    constructor (private readonly limiter: InvestigationLimiterLike | undefined) {}

    /** Rejects with the limiter's error when it gives no slot, such as `TrypatchLimitedError`. */
    async acquire (signal: AbortSignal | undefined): Promise<void> {
        const { limiter } = this
        if (limiter === undefined) return
        await new Promise<void>((resolve, reject) => {
            const waitForRelease = async (): Promise<void> => {
                await new Promise<void>((endTask) => {
                    this.endTask = endTask
                    resolve()
                })
            }
            // Once the task started, `reject` does nothing, so this only reports a limiter that never ran it.
            this.limiterFinished = limiter.run(waitForRelease, signal).then(() => {
                reject(new Error('The limiter neither ran the investigation nor said why'))
            }, reject)
        })
    }

    /** Resolves once the limiter can give the slot to another call, at once when no slot is held. */
    async release (): Promise<void> {
        this.endTask?.()
        await this.limiterFinished
    }
}
