import { loadCore } from './loadCore'

const OPTIONS = { investigationProvider: { provider: 'claude', apiKey: 'key' }, resultSchema: { type: 'string' } }
const FAILED_CALL = {
    functionKind: 'TypeScript method',
    functionName: 'PricingService.getQuote',
    startedAt: '2027-01-02T10:00:00.000Z',
    durationMs: 12,
    arguments: '[]',
    error: 'Error: no price for jane@example.com',
}

describe('loadCore', () => {
    it('should exchange steps and replies with an investigation', () => {
        const { DecoratedFunction } = loadCore()
        const investigation = new DecoratedFunction(JSON.stringify(OPTIONS)).startInvestigation(JSON.stringify(FAILED_CALL))

        expect(JSON.parse(investigation.nextStep())).toEqual({ type: 'acquireLimiterSlot' })
        // Redacting needs random bytes, which the binding has to get from JavaScript.
        const request = investigation.nextStep('null')
        expect(JSON.parse(request)).toMatchObject({ type: 'sendHttpRequest', url: 'https://api.anthropic.com/v1/messages' })
        expect(request).not.toContain('jane@example.com')
    })

    it('should throw the core\'s message for options no investigation could work with', () => {
        const { DecoratedFunction } = loadCore()

        expect(() => new DecoratedFunction('{}')).toThrow('Invalid options: missing field `investigationProvider`')
    })
})
