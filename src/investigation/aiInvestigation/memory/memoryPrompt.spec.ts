import { compileCelMatcher, type CelCallVariables } from '../cel'
import { builderWithoutSteps } from '../../../test/memoryBuilder'
import { compileBuilder } from './builder'
import { buildConfirmationPrompt } from './memoryPrompt'
import type { MemoryEntry } from './entries'
import type { BuiltOutcome } from './types'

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
    }
    const built: BuiltOutcome = { outcome: { type: 'result', explanation: 'Rate limited', result: { price: 6 } }, stepResults: {} }

    it('should show the entry, its outcome for this call and the first call, without empty step or non-matching sections', () => {
        const prompt = buildConfirmationPrompt(entry, built)

        expect(prompt).toContain('Matcher: error.status >= 400')
        expect(prompt).toContain(`outcomeExpression: '${entry.builder.source.outcomeExpression}'`)
        expect(prompt).toContain('result: { price: 6 }')
        expect(prompt).toContain('status: 429')
        expect(prompt).not.toContain('Step results')
        expect(prompt).not.toContain('must not match, numbered')
    })

    it('should show the results of the builder\'s steps for this call', () => {
        const withStep = {
            ...entry,
            builder: compileBuilder({
                steps: [{ type: 'toolCall', name: 'discount', toolName: 'lookup_discount', inputExpression: '{"qty": args[0].qty}' }],
                outcomeExpression: '{"type": "result", "result": {"price": args[0].qty * 2.0 - steps.discount.percent}}',
            }),
        }

        const prompt = buildConfirmationPrompt(withStep, { ...built, stepResults: { discount: { percent: 1 } } })

        expect(prompt).toContain('toolName: \'lookup_discount\'')
        expect(prompt).toContain('Step results for this call:\n{ discount: { percent: 1 } }')
    })

    it('should number the calls the matcher must not match', () => {
        const prompt = buildConfirmationPrompt({ ...entry, nonMatchingCalls: [callWithStatus(404)] }, built)

        expect(prompt).toContain('Calls the matcher must not match, numbered:\n1. ')
        expect(prompt).toContain('status: 404')
    })
})
