import { trypatch, type InvestigationMemoryStore } from '@ssandir/trypatch'
import { QuoteSchema, type Quote } from './quick-start'
import { pricingClient, redis } from './shared'

const investigationProvider = { provider: 'openai', apiKey: process.env.OPENAI_API_KEY! } as const

// #region memory
export class PricingService {
    @trypatch({
        aiInvestigation: {
            resultSchema: QuoteSchema,
            investigationProvider,
            memory: { confirmationsRequired: 2 },
        },
    })
    async getQuote (productId: string): Promise<Quote> {
        return await pricingClient.fetchQuote(productId)
    }
}
// #endregion memory

// #region memory-store
// A Keyv instance fits as is; this wraps a Redis client whose get resolves with null for a missing key.
const sharedMemory: InvestigationMemoryStore = {
    get: async key => await redis.get(key) ?? undefined,
    set: async (key, value) => await redis.set(key, value),
}

export class CatalogService {
    @trypatch({
        aiInvestigation: {
            resultSchema: QuoteSchema,
            investigationProvider,
            memory: { store: sharedMemory, namespace: 'catalog.getQuote' },
        },
    })
    async getQuote (productId: string): Promise<Quote> {
        return await pricingClient.fetchQuote(productId)
    }
}
// #endregion memory-store
