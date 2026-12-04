import { Logger } from '../../../../logger'
import { compileCelMatcher, type CelCallVariables } from '../../cel'
import { builderWithoutSteps } from '../../../../test/memoryBuilder'
import { compileBuilder } from '../builder'
import { FAILED_CALLS_KEPT, MATCH_RECORD_INTERVAL_MS, MemoryEntries } from './memoryEntries'
import { InProcessMemoryStore } from './memoryStore'
import { CompiledExpressionCache, parseStoredEntries } from './storedEntries'
import type { FailedCall, MemoryEntry } from './types'

describe('MemoryEntries', () => {
    const info = jest.fn()
    const warn = jest.fn()
    const logger = new Logger({ logger: { ...console, info, warn } })
    const storeKey = 'trypatch:memory:pricing'

    function callWithStatus (status: number): CelCallVariables {
        return {
            error: { name: 'HttpError', message: 'Request failed', status },
            args: [{ qty: 3, placedAt: new Date('2026-11-30T09:00:00Z'), total: 12n }],
            methodName: 'getQuote',
            methodMetadata: { static: false, private: false },
            timing: { startedAt: new Date('2026-11-30T10:00:00Z'), durationMs: 40 },
        }
    }
    const expressions = {
        matcher: compileCelMatcher('error.status >= 400'),
        builder: compileBuilder({
            steps: [{ type: 'toolCall', name: 'discount', toolName: 'lookup_discount', inputExpression: '{"qty": args[0].qty}' }],
            outcomeExpression: '{"type": "result", "result": {"price": args[0].qty * 2.0 - steps.discount.percent}}',
        }),
    }

    async function storedEntries (store: InProcessMemoryStore): Promise<MemoryEntry[]> {
        const value = await store.get(storeKey)
        return value === undefined ? [] : parseStoredEntries(value, new CompiledExpressionCache())
    }

    async function rememberedEntry (maxNonMatchingCalls = 5): Promise<{ entries: MemoryEntries, store: InProcessMemoryStore, entry: MemoryEntry }> {
        const store = new InProcessMemoryStore()
        const entries = new MemoryEntries(store, 'pricing', maxNonMatchingCalls, logger)
        await entries.remember(expressions, 'Rate limited', callWithStatus(429))
        const [entry] = await storedEntries(store)
        if (!entry) {
            throw new Error('Expected a remembered entry')
        }
        return { entries, store, entry }
    }

    const rememberedAt = new Date('2026-12-01T10:00:00Z')

    function laterBy (ms: number): Date {
        return new Date(rememberedAt.getTime() + ms)
    }

    beforeEach(() => {
        jest.useFakeTimers({ now: rememberedAt, doNotFake: ['queueMicrotask', 'nextTick'] })
    })

    afterEach(() => {
        jest.useRealTimers()
        jest.clearAllMocks()
    })

    it('should store an entry under its namespace and read it back with its calls intact', async () => {
        const { entries, entry } = await rememberedEntry()

        expect(entry).toMatchObject({ confirmations: 1, explanation: 'Rate limited', firstCall: callWithStatus(429), nonMatchingCalls: [], failedCalls: [], rememberedAt, lastMatchedAt: rememberedAt })
        expect(entry.matcher.source).toBe('error.status >= 400')
        expect(entry.builder.source).toEqual(expressions.builder.source)
        expect((await entries.find(callWithStatus(503)))?.id).toBe(entry.id)
    })

    it('should store a second entry for a call an entry already matches, after the first, which keeps matching', async () => {
        const { entries, store, entry } = await rememberedEntry()

        const duplicate = await entries.remember({ ...expressions, matcher: compileCelMatcher('error.status == 429') }, 'Duplicate', callWithStatus(429))

        expect((await storedEntries(store)).map(stored => stored.id)).toEqual([entry.id, duplicate.id])
        expect((await entries.find(callWithStatus(429)))?.id).toBe(entry.id)
    })

    it('should start the count over on an adjustment, keeping a call the old matcher wrongly accepted', async () => {
        const { entries, store, entry } = await rememberedEntry()
        const adjusted = { matcher: compileCelMatcher('error.status == 429'), builder: compileBuilder(builderWithoutSteps('{"type": "result", "result": {"price": 1.0}}')) }
        await entries.recordConfirmation(entry)
        jest.setSystemTime(laterBy(1000))
        await entries.adjust(entry, adjusted, undefined)
        const [stillMatchingCall] = await storedEntries(store)
        await entries.adjust(entry, adjusted, callWithStatus(404))
        const [withNonMatchingCall] = await storedEntries(store)

        expect(stillMatchingCall).toMatchObject({ confirmations: 1, nonMatchingCalls: [], rememberedAt })
        expect(stillMatchingCall?.builder.source).toEqual(adjusted.builder.source)
        expect(withNonMatchingCall).toMatchObject({ confirmations: 1, nonMatchingCalls: [callWithStatus(404)] })
    })

    it('should keep the latest FAILED_CALLS_KEPT failed calls, read back intact, and drop the count to 0', async () => {
        const { entries, store, entry } = await rememberedEntry()
        await entries.recordConfirmation(entry)
        const failedCalls: FailedCall[] = [404, 409, 500, 502].map((status, index) => ({
            call: callWithStatus(status),
            failedAt: laterBy(index * 1000),
            failure: { type: 'resultToolFailed', toolName: 'fetch_price', message: `Error: failed with ${status}` },
        }))

        for (const failedCall of failedCalls) {
            await entries.recordFailure(entry, failedCall)
        }

        const [failedEntry] = await storedEntries(store)
        expect(failedEntry?.confirmations).toBe(0)
        expect(failedEntry?.failedCalls).toEqual(failedCalls.slice(-FAILED_CALLS_KEPT))
    })

    it('should record a match only once MATCH_RECORD_INTERVAL_MS has passed since the last match', async () => {
        const { entries, store, entry } = await rememberedEntry()
        const set = jest.spyOn(store, 'set')

        jest.setSystemTime(laterBy(MATCH_RECORD_INTERVAL_MS - 1))
        await entries.recordMatch(entry)
        expect(set).not.toHaveBeenCalled()

        jest.setSystemTime(laterBy(MATCH_RECORD_INTERVAL_MS))
        await entries.recordMatch(entry)
        expect(await storedEntries(store)).toMatchObject([{ lastMatchedAt: laterBy(MATCH_RECORD_INTERVAL_MS) }])
    })

    it('should log a failed write when recording a match, without throwing', async () => {
        const { entries, store, entry } = await rememberedEntry()
        jest.spyOn(store, 'set').mockRejectedValue(new Error('Store unavailable'))
        jest.setSystemTime(laterBy(MATCH_RECORD_INTERVAL_MS))

        await entries.recordMatch(entry)

        expect(warn).toHaveBeenCalledWith(`[ssandir/trypatch] Couldn't record when a remembered failure last matched under ${storeKey}`, expect.any(Error))
    })

    it('should not write when forgetting an entry that is already gone', async () => {
        const { entries, store, entry } = await rememberedEntry()
        await entries.forget(entry)
        const set = jest.spyOn(store, 'set')

        await entries.forget(entry)

        expect(set).not.toHaveBeenCalled()
    })

    it('should forget an entry whose matcher wrongly accepts more calls than maxNonMatchingCalls', async () => {
        const { entries, store, entry } = await rememberedEntry(1)
        const narrower = { ...expressions, matcher: compileCelMatcher('error.status == 429') }

        await entries.adjust(entry, narrower, callWithStatus(404))
        await entries.adjust(entry, narrower, callWithStatus(500))

        expect(await storedEntries(store)).toEqual([])
        expect(info).toHaveBeenCalledWith('[ssandir/trypatch] Forgetting a remembered failure whose matcher wrongly accepted more than 1 calls')
    })

    it('should treat an unreadable stored value as empty and overwrite it on the next change', async () => {
        const store = new InProcessMemoryStore()
        await store.set(storeKey, '{"not": "devalue"')
        const entries = new MemoryEntries(store, 'pricing', 5, logger)

        expect(await entries.find(callWithStatus(429))).toBeUndefined()
        await entries.remember(expressions, 'Rate limited', callWithStatus(429))

        expect(warn).toHaveBeenCalledWith(`[ssandir/trypatch] Ignoring unreadable memory stored under ${storeKey}, which the next change overwrites`, expect.any(Error))
        expect(await storedEntries(store)).toHaveLength(1)
    })
})
