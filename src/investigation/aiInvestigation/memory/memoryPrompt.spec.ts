import { compileCelBuilder, compileCelMatcher, type CelCallVariables } from '../cel'
import { buildConfirmationPrompt } from './memoryPrompt'
import type { MemoryEntry } from './entries'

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
        builder: compileCelBuilder('{"type": "result", "result": {"price": args[0].qty * 2.0}}'),
        confirmations: 1,
        explanation: 'Rate limited',
        firstCall: callWithStatus(429),
        nonMatchingCalls: [],
    }
    const builtOutcome = { type: 'result', explanation: 'Rate limited', result: { price: 6 } }

    it('should show the entry, its outcome for this call and the first call, without an empty non-matching section', () => {
        const prompt = buildConfirmationPrompt(entry, builtOutcome)

        expect(prompt).toContain('Matcher: error.status >= 400')
        expect(prompt).toContain(`Builder: ${entry.builder.source}`)
        expect(prompt).toContain('result: { price: 6 }')
        expect(prompt).toContain('status: 429')
        expect(prompt).not.toContain('must not match, numbered')
    })

    it('should number the calls the matcher must not match', () => {
        const prompt = buildConfirmationPrompt({ ...entry, nonMatchingCalls: [callWithStatus(404)] }, builtOutcome)

        expect(prompt).toContain('Calls the matcher must not match, numbered:\n1. ')
        expect(prompt).toContain('status: 404')
    })
})
