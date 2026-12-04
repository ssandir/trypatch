import { InvestigationLimiter, TrypatchLimitedError, trypatch, type InvestigationLimiterLike } from '@ssandir/trypatch'
import { QuoteSchema, type Quote } from './quick-start'
import { currencyClient, pricingClient, redisQuota, reportClient, type Report } from './shared'

// #region limiter
const investigationProvider = { provider: 'openai', apiKey: process.env.OPENAI_API_KEY! } as const
const pricingLimiter = new InvestigationLimiter({ maxConcurrent: 2, maxPerMinute: 20, waitForFreeSlot: false })

export class PricingService {
    @trypatch({ aiInvestigation: { resultSchema: QuoteSchema, investigationProvider, limiter: pricingLimiter } })
    async getQuote (productId: string): Promise<Quote> {
        return await pricingClient.fetchQuote(productId)
    }

    @trypatch({ aiInvestigation: { resultSchema: QuoteSchema, investigationProvider, limiter: pricingLimiter } })
    async toEur (quote: Quote): Promise<Quote> {
        return await currencyClient.toEur(quote)
    }
}

export class ReportService {
    @trypatch({ aiInvestigation: { investigationProvider, limiter: new InvestigationLimiter({ maxConcurrent: 1, maxWaitMs: 5 * 60_000 }) } })
    async generate (reportId: string): Promise<Report> {
        return await reportClient.generate(reportId)
    }
}
// #endregion limiter

// #region own-limiter
export const fleetLimiter: InvestigationLimiterLike = {
    run: async (task) => {
        if (!await redisQuota.tryTake('trypatch-investigations')) {
            throw new TrypatchLimitedError()
        }
        return await task()
    },
}
// #endregion own-limiter
