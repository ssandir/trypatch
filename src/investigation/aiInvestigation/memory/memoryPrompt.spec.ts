import { compileCelMatcher, type CelCallVariables } from '../cel'
import { builderWithoutSteps } from '../../../test/memoryBuilder'
import { waitTool } from '../tools/builtin'
import { compileBuilder, evaluateBuilder } from './builder'
import { buildConfirmationPrompt, retryAfterBuilderExample } from './memoryPrompt'
import type { FailedEntry, MemoryEntry } from './entries'
import type { BuiltOutcome } from './types'

describe('memoryPrompt', () => {
    describe('buildConfirmationPrompt', () => {
        function callWithStatus (status: number): CelCallVariables {
            return {
                error: { name: 'HttpError', message: 'Request failed', status },
                args: [{ qty: 3 }],
                methodName: 'getQuote',
                methodMetadata: { static: false, private: false },
                timing: { startedAt: new Date('2026-11-30T10:00:00Z'), durationMs: 40 },
            }
        }
        const entry: MemoryEntry = {
            id: 'entry-1',
            matcher: compileCelMatcher('error.status >= 400'),
            builder: compileBuilder(builderWithoutSteps('{"type": "result", "result": {"price": args[0].qty * 2.0}}')),
            confirmations: 1,
            explanation: 'Rate limited',
            firstCall: callWithStatus(429),
            nonMatchingCalls: [],
            rememberedAt: new Date('2026-11-30T10:00:01Z'),
            lastMatchedAt: new Date('2026-12-02T08:30:00Z'),
        }
        const built: BuiltOutcome = { outcome: { type: 'result', explanation: 'Rate limited', result: { price: 6 } }, stepResults: {} }

        it('should show the entry, its outcome for this call and the first call, without empty step or non-matching sections', () => {
            const prompt = buildConfirmationPrompt(entry, built, [])

            expect(prompt).toContain('Matcher: error.status >= 400')
            expect(prompt).toContain(`outcomeExpression: '${entry.builder.source.outcomeExpression}'`)
            expect(prompt).toContain('result: { price: 6 }')
            expect(prompt).toContain('status: 429')
            expect(prompt).toContain('Remembered at 2026-11-30T10:00:01.000Z, last matched a call at 2026-12-02T08:30:00.000Z, confirmed by 1 investigation including the one that learned it.')
            expect(prompt).not.toContain('steps already ran')
            expect(prompt).not.toContain('must not match, numbered')
            expect(prompt).not.toContain('failed and is no longer used')
        })

        it('should show the results of the builder\'s steps for this call', () => {
            const withStep = {
                ...entry,
                builder: compileBuilder({
                    steps: [{ type: 'toolCall', name: 'discount', toolName: 'lookup_discount', inputExpression: '{"qty": args[0].qty}' }],
                    outcomeExpression: '{"type": "result", "result": {"price": args[0].qty * 2.0 - steps.discount.percent}}',
                }),
            }

            const prompt = buildConfirmationPrompt(withStep, { ...built, stepResults: { discount: { percent: 1 } } }, [])

            expect(prompt).toContain('toolName: \'lookup_discount\'')
            expect(prompt).toContain('steps already ran for this call and returned:\n{ discount: { percent: 1 } }')
        })

        it('should number the calls the matcher must not match', () => {
            const prompt = buildConfirmationPrompt({ ...entry, nonMatchingCalls: [callWithStatus(404)] }, built, [])

            expect(prompt).toContain('Calls the matcher must not match, numbered:\n1. ')
            expect(prompt).toContain('status: 404')
        })

        it('should show failed entries for calls like this one, with where and when each failed', () => {
            const failedEntry: FailedEntry = {
                id: 'entry-0',
                matcher: compileCelMatcher('error.status == 429'),
                builder: compileBuilder(builderWithoutSteps('{"type": "resultTool", "toolName": "fetch_price", "input": {}}')),
                explanation: 'The page moved',
                firstCall: callWithStatus(429),
                failedCall: callWithStatus(429),
                failedAt: new Date('2026-12-03T12:00:00Z'),
                failure: { type: 'resultToolFailed', toolName: 'fetch_price', message: 'Error: layout changed' },
            }

            const prompt = buildConfirmationPrompt(entry, built, [failedEntry])

            expect(prompt).toContain('Memory written earlier for calls like this one failed and is no longer used.')
            expect(prompt).toContain('1. Matcher: error.status == 429')
            expect(prompt).toContain('The result tool fetch_price in its outcome failed at 2026-12-03T12:00:00.000Z with "Error: layout changed" for this call: ')
        })
    })

    describe('retryAfterBuilderExample', () => {
        it('should wait a whole number of milliseconds, then retry', async () => {
            const callByName = jest.fn<Promise<unknown>, [string, unknown]>().mockResolvedValue('Waited 1500ms')
            const call: CelCallVariables = {
                error: { name: 'RateLimitError', message: 'Slow down', retryAfterSeconds: 1.5 },
                args: [],
                methodName: 'getQuote',
                methodMetadata: { static: false, private: false },
                timing: { startedAt: new Date('2026-11-30T10:00:00Z'), durationMs: 40 },
            }

            const { result } = await evaluateBuilder(compileBuilder(retryAfterBuilderExample), call, { callByName })

            expect(callByName).toHaveBeenCalledWith(waitTool.name, { durationMs: 1500 })
            expect(result).toEqual({ type: 'resultTool', toolName: 'retry', input: {} })
        })
    })
})
