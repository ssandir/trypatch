import { convertToCelValue } from './convertToCelValue'

describe('convertToCelValue', () => {
    it('should give null for what is nested too deep', () => {
        const outermost: Record<string, unknown> = {}
        let innermost = outermost
        for (let depth = 0; depth < 200; depth++) {
            innermost = innermost['next'] = {}
        }

        expect(JSON.stringify(convertToCelValue(outermost))).toBe(`${'{"next":'.repeat(20)}null${'}'.repeat(20)}`)
    })

    it('should go less deep, but keep every item, when objects list each other', () => {
        type Customer = { id: number, friends: Customer[] }
        const customers = Array.from({ length: 12 }, (_, id): Customer => ({ id, friends: [] }))
        for (const customer of customers) {
            customer.friends = customers.filter(other => other !== customer)
        }

        const converted = convertToCelValue(customers) as Customer[]

        expect(converted.map(({ id }) => id)).toEqual(customers.map(({ id }) => id))
        expect(JSON.stringify(converted).length).toBeLessThan(2_000_000)
    })
})
