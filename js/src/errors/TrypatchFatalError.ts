/**
 * Invalid trypatch usage (e.g. decorating a class); always propagates.
 * @group Errors
 */
export class TrypatchFatalError extends Error {
    constructor (message: string) {
        super(message)
        this.name = 'TrypatchFatalError'
    }
}
