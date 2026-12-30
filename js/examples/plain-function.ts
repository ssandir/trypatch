import { QuoteSchema, type Quote } from './quick-start'
import { pricingClient } from './shared'

// #region plain-function
import { trypatch } from '@ssandir/trypatch'

async function fetchQuote (productId: string): Promise<Quote> {
    return await pricingClient.fetchQuote(productId)
}

export const getQuote = trypatch({
    aiInvestigation: {
        resultSchema: QuoteSchema,
        investigationProvider: { provider: 'claude', apiKey: process.env.ANTHROPIC_API_KEY! },
    },
})(fetchQuote)
// #endregion plain-function
