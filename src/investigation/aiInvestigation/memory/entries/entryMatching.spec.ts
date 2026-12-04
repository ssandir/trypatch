import { compileCelMatcher, type CelCallVariables } from '../../cel'
import { builderWithoutSteps } from '../../../../test/memoryBuilder'
import { compileBuilder } from '../builder'
import { findMatchingEntry } from './entryMatching'
import type { MemoryEntry } from './types'

describe('findMatchingEntry', () => {
    const call: CelCallVariables = {
        error: { name: 'HttpError', message: 'Too many requests', status: 429 },
        args: [{ region: 'eu' }],
        methodName: 'getQuote',
        methodMetadata: { static: false, private: false },
        timing: { startedAt: new Date('2026-11-30T10:00:00Z'), durationMs: 40 },
    }

    function entry (id: string, matcher: string): MemoryEntry {
        return {
            id,
            matcher: compileCelMatcher(matcher),
            builder: compileBuilder(builderWithoutSteps('{"type": "cannotDetermine", "reason": "rate limited"}')),
            confirmations: 1,
            explanation: 'Rate limited',
            firstCall: call,
            nonMatchingCalls: [],
            failedCalls: [],
            rememberedAt: new Date('2026-11-30T10:00:00Z'),
            lastMatchedAt: new Date('2026-11-30T10:00:00Z'),
        }
    }

    it('should return the earliest entry whose matcher accepts the call', () => {
        expect(findMatchingEntry([entry('a', 'error.status == 500'), entry('b', 'error.status == 429'), entry('c', 'true')], call)?.id).toBe('b')
    })

    it('should treat a failing matcher as no match', () => {
        expect(findMatchingEntry([entry('a', 'error.code == "E1"'), entry('b', 'true')], call)?.id).toBe('b')
    })
})
