import { scriptedProvider } from './scriptedProvider'

/** Makes the global `fetch` play OpenAI, whose model answers every investigation with `outcome`. */
export function mockOutcomeFromProvider (outcome: Record<string, unknown>): { requestBodies: string[] } {
    const { config, requestBodies } = scriptedProvider('openai', [{ answer: { outcome } }])
    jest.spyOn(globalThis, 'fetch').mockImplementation(config.fetch)
    return { requestBodies }
}
