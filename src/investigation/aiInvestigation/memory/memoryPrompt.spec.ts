import type { CelCallVariables } from '../cel'
import { buildConfirmationPrompt } from './memoryPrompt'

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
    const entry = {
        matcher: 'error.status >= 400',
        builder: '{"type": "result", "result": {"price": args[0].qty * 2.0}}',
        builtOutcome: { type: 'result', result: { price: 6 } },
        firstCall: callWithStatus(429),
    }

    it('should show the entry, its outcome for this call and the first call, without empty exclusion sections', () => {
        const prompt = buildConfirmationPrompt({ ...entry, exclusions: [], excludedCalls: [] })

        expect(prompt).toContain(`Matcher: ${entry.matcher}`)
        expect(prompt).toContain(`Builder: ${entry.builder}`)
        expect(prompt).toContain('result: { price: 6 }')
        expect(prompt).toContain('status: 429')
        expect(prompt).not.toContain('Exclusions')
        expect(prompt).not.toContain('excluded so far')
    })

    it('should list exclusions and the calls that caused them', () => {
        const prompt = buildConfirmationPrompt({ ...entry, exclusions: ['error.status == 404'], excludedCalls: [callWithStatus(404)] })

        expect(prompt).toContain('error.status == 404')
        expect(prompt).toContain('status: 404')
    })
})
