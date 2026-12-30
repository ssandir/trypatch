import { z } from 'zod/v4'
import { TrypatchCannotDetermineError } from '../../errors'
import type { Schema } from '../../schema/types'
import type { InvestigationOutcome, SourcedOutcome } from './outcomeSchema'
import { resolveOutcome } from './resolveOutcome'
import { defineTool } from './tools'

function fromInvestigation (outcome: InvestigationOutcome): SourcedOutcome {
    return { outcome, source: 'investigation' }
}

describe('resolveOutcome', () => {
    const noResolutionOptions = { resultSchema: undefined, customErrors: undefined, resultTools: undefined, toolContext: undefined, signal: undefined }

    it('should return a result tool\'s value as the result', async () => {
        const schema = z.object({ inStock: z.boolean() })
        const resultTool = defineTool({
            name: 'submit_investigation',
            description: 'Submit the final investigation result',
            parameters: schema,
            execute: (input: z.infer<typeof schema>): z.infer<typeof schema> => input,
        })

        await expect(resolveOutcome(
            fromInvestigation({ type: 'resultTool', explanation: 'test explanation', toolName: 'submit_investigation', input: { inStock: true } }),
            { ...noResolutionOptions, resultSchema: schema, resultTools: [resultTool] },
        )).resolves.toEqual({ type: 'result', result: { inStock: true }, explanation: 'test explanation', source: 'investigation' })
    })

    it('should hand result tools the call\'s signal', async () => {
        const controller = new AbortController()
        let resultToolSignal: AbortSignal | undefined
        const resultTool = defineTool({
            name: 'submit',
            description: 'Submit the result',
            execute: (_input, _context, { signal }) => {
                resultToolSignal = signal
                return 'submitted'
            },
        })

        // Without a resultSchema to infer from, the result tool's string result needs the generic `Schema`.
        await resolveOutcome<Schema, unknown>(
            fromInvestigation({ type: 'resultTool', explanation: 'test explanation', toolName: 'submit', input: {} }),
            { ...noResolutionOptions, resultTools: [resultTool], signal: controller.signal },
        )

        expect(resultToolSignal?.aborted).toBe(false)
        controller.abort()
        expect(resultToolSignal?.aborted).toBe(true)
    })

    it('should construct the matching custom error with its parsed parameter', async () => {
        class RetryableError extends Error {
            constructor (public readonly param: { reason: string }) {
                super(param.reason)
            }
        }

        const resolved = await resolveOutcome(
            fromInvestigation({ type: 'error', explanation: 'test explanation', error: 'RetryableError', errorSchema: { reason: 'network blip' } }),
            { ...noResolutionOptions, customErrors: [{ name: 'RetryableError', errorConstructor: RetryableError, errorParameterSchema: z.object({ reason: z.string() }) }] },
        )

        expect(resolved).toEqual({ type: 'error', error: new RetryableError({ reason: 'network blip' }), explanation: 'test explanation', source: 'investigation' })
    })

    it('should construct the custom error the model picked by name when constructor names collide', async () => {
        // Both classes get the same empty name, like minified classes that share a short name.
        const createAnonymousErrorClass = () => class extends Error {}
        const rateLimitedError = createAnonymousErrorClass()
        const notFoundError = createAnonymousErrorClass()

        const resolved = await resolveOutcome(
            fromInvestigation({ type: 'error', explanation: 'test explanation', error: 'NotFound', errorSchema: {} }),
            {
                ...noResolutionOptions,
                customErrors: [
                    { name: 'RateLimited', errorConstructor: rateLimitedError },
                    { name: 'NotFound', errorConstructor: notFoundError },
                ],
            },
        )

        expect(resolved.type === 'error' && resolved.error).toBeInstanceOf(notFoundError)
    })

    it('should construct a custom error without errorParameterSchema with no parameter, whatever the model sent', async () => {
        let constructedWith: unknown[] | undefined
        class StaleCacheError extends Error {
            constructor (...args: unknown[]) {
                super('stale cache')
                constructedWith = args
            }
        }

        await resolveOutcome(
            fromInvestigation({ type: 'error', explanation: 'test explanation', error: 'StaleCacheError', errorSchema: { reason: 'ignored' } }),
            { ...noResolutionOptions, customErrors: [{ name: 'StaleCacheError', errorConstructor: StaleCacheError }] },
        )

        expect(constructedWith).toEqual([undefined])
    })

    it('should turn cannotDetermine into TrypatchCannotDetermineError with the AI-provided reason', async () => {
        const resolved = await resolveOutcome(
            fromInvestigation({ type: 'cannotDetermine', explanation: 'test explanation', reason: 'logs contain no identifiable cause' }),
            noResolutionOptions,
        )

        expect(resolved).toEqual({ type: 'error', error: new TrypatchCannotDetermineError('logs contain no identifiable cause'), explanation: 'test explanation', source: 'investigation' })
    })

    it('should wrap a non-Error a result tool throws in an Error', async () => {
        const resultTool = defineTool({
            name: 'fetch_backup',
            description: 'Fetch the quote from the backup service',
            execute: () => {
                // eslint-disable-next-line @typescript-eslint/only-throw-error -- a non-Error throw is what's under test
                throw 'backup unavailable'
            },
        })

        const resolved = await resolveOutcome(
            fromInvestigation({ type: 'resultTool', explanation: 'backup has the quote', toolName: 'fetch_backup', input: {} }),
            { ...noResolutionOptions, resultTools: [resultTool] },
        )

        expect(resolved).toEqual({
            type: 'error',
            error: expect.objectContaining({ message: 'backup unavailable', cause: 'backup unavailable' }),
            explanation: 'backup has the quote',
            source: 'investigation',
        })
    })

    it('should resolve a result that doesn\'t match resultSchema as an error', async () => {
        const resolved = await resolveOutcome(
            fromInvestigation({ type: 'result', explanation: 'test explanation', result: { inStock: 'yes' } }),
            { ...noResolutionOptions, resultSchema: z.object({ inStock: z.boolean() }) },
        )

        expect(resolved).toEqual({ type: 'error', error: expect.any(Error), explanation: 'test explanation', source: 'investigation' })
    })
})
