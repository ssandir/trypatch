import { convertToCoreValue } from './convertToCoreValue'

describe('convertToCoreValue', () => {
    it('should write values like JSON.stringify, but keep the ones it loses', () => {
        const at = new Date('2027-01-02T10:00:00.000Z')

        expect(convertToCoreValue({
            at,
            invalidDate: new Date('never'),
            bytes: Buffer.from('hi'),
            notFinite: NaN,
            smallBigInt: 5n,
            largeBigInt: 2n ** 60n,
            money: { cents: 5, toJSON: () => '0.05 EUR' },
            byRegion: new Map([['eu', at]]),
            tags: new Set(['a']),
            error: new TypeError('no price'),
        })).toEqual({
            at: { $trypatch: { timestamp: '2027-01-02T10:00:00.000Z' } },
            invalidDate: null,
            bytes: { $trypatch: { bytes: 'aGk=' } },
            notFinite: 'NaN',
            smallBigInt: 5,
            largeBigInt: '1152921504606846976',
            money: '0.05 EUR',
            byRegion: { eu: { $trypatch: { timestamp: '2027-01-02T10:00:00.000Z' } } },
            tags: ['a'],
            error: { name: 'TypeError', message: 'no price' },
        })
    })

    it('should give null for nothing, and text for an object that points back at itself', () => {
        const order: Record<string, unknown> = { id: 'o-1' }
        order['self'] = order

        expect(convertToCoreValue(undefined)).toBeNull()
        expect(convertToCoreValue(order)).toBe('<ref *1> { id: \'o-1\', self: [Circular *1] }')
    })
})
