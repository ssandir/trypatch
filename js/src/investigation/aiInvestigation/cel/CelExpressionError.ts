/** A CEL expression failed to compile or evaluate; its message is written for the model, which gets it back to fix the expression. */
export class CelExpressionError extends Error {
    constructor (message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'CelExpressionError'
    }
}
