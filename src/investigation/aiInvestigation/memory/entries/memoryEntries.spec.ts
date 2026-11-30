import { Logger } from '../../../../logger'
import { compileCelBuilder, compileCelMatcher, type CelCallVariables } from '../../cel'
import { MemoryEntries } from './memoryEntries'
import { InProcessMemoryStore } from './memoryStore'
import type { MemoryEntry } from './types'

describe('MemoryEntries', () => {
    const info = jest.fn()

    function callWithStatus (status: number): CelCallVariables {
        return {
            error: { name: 'HttpError', message: 'Request failed', status },
            args: [{ qty: 3 }],
            methodName: 'getQuote',
            methodMetadata: { static: false, private: false },
            timing: { startedAt: new Date('2026-11-30T10:00:00Z'), durationMs: 40 },
        }
    }
    const expressions = {
        matcher: compileCelMatcher('error.status >= 400'),
        builder: compileCelBuilder('{"type": "result", "result": {"price": args[0].qty * 2.0}}'),
    }

    async function rememberedEntry (): Promise<{ entries: MemoryEntries, store: InProcessMemoryStore, entry: MemoryEntry }> {
        const store = new InProcessMemoryStore()
        const entries = new MemoryEntries(store, new Logger({ logger: { ...console, info } }))
        await entries.remember(expressions, 'Rate limited', callWithStatus(429))
        const [entry] = await store.list()
        if (!entry) {
            throw new Error('Expected a remembered entry')
        }
        return { entries, store, entry }
    }

    afterEach(() => {
        jest.clearAllMocks()
    })

    it('should remember a learned entry with one confirmation, unless an entry already matches its first call', async () => {
        const { entries, store, entry } = await rememberedEntry()

        await entries.remember({ ...expressions, matcher: compileCelMatcher('error.status == 429') }, 'Duplicate', callWithStatus(429))

        expect(await store.list()).toEqual([entry])
        expect(entry).toMatchObject({ confirmations: 1, explanation: 'Rate limited', nonMatchingCalls: [] })
    })

    it('should start the count over on an adjustment, keeping a call the old matcher wrongly accepted', async () => {
        const { entries, store, entry } = await rememberedEntry()
        const adjusted = { matcher: compileCelMatcher('error.status == 429'), builder: compileCelBuilder('{"type": "result", "result": {"price": 1.0}}') }
        await entries.recordConfirmation(entry)
        await entries.adjust(entry, adjusted, undefined)
        const [stillMatchingCall] = await store.list()
        await entries.adjust(entry, adjusted, callWithStatus(404))
        const [withNonMatchingCall] = await store.list()

        expect(stillMatchingCall).toMatchObject({ ...adjusted, confirmations: 1, nonMatchingCalls: [] })
        expect(withNonMatchingCall).toMatchObject({ confirmations: 1, nonMatchingCalls: [callWithStatus(404)] })
    })

    it('should forget an entry whose matcher wrongly accepts a sixth call', async () => {
        const { entries, store, entry } = await rememberedEntry()
        const withFiveNonMatchingCalls = { ...entry, nonMatchingCalls: [500, 501, 502, 503, 504].map(callWithStatus) }

        await entries.adjust(withFiveNonMatchingCalls, { ...expressions, matcher: compileCelMatcher('error.status == 429') }, callWithStatus(505))

        expect(await store.list()).toEqual([])
        expect(info).toHaveBeenCalledWith('[ssandir/trypatch] Forgetting a remembered failure whose matcher wrongly accepted more than 5 calls')
    })
})
