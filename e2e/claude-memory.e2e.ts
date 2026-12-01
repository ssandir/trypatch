// Real Claude calls against the packed @ssandir/trypatch. Scenario: the same carrier format change as
// claude.e2e.ts (remote routes answer `eta_days: null` plus `eta_range`), hit three times with slightly
// different orders. With `memory.confirmationsRequired: 2`, the first failure is investigated and
// remembered, the second gets a confirmation turn, and the third gets its quote without a provider call.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import { inspect, styleText } from 'node:util'
import { trypatch, type ResolvedOutcome } from '@ssandir/trypatch'
import { z } from 'zod'
import { startCarrierStub, type ApmEntry, type CarrierStub } from './support/carrierStub.ts'
import {
    createRecordingFetch,
    createRecordingLogger,
    writeReport,
    type RecordedExchange,
    type RecordedLog,
} from './support/recorder.ts'

function requireEnv (name: string): string {
    const value = process.env[name]
    if (!value) {
        throw new Error(`${name} is not set. Export it or put it in e2e/.env; this test makes a real API call.`)
    }
    return value
}

const anthropicApiKey = requireEnv('ANTHROPIC_API_KEY')

const carrierApiKey = `ck_live_${randomBytes(12).toString('hex')}`
const carrierAccessToken = `ct_${randomBytes(16).toString('hex')}`

const exchanges: RecordedExchange[] = []
const logs: RecordedLog[] = []
const investigationEnds: ResolvedOutcome[] = []
const apmLog: ApmEntry[] = []

// ---- "Application code" -------------------------------------------------------------------

type Order = {
    orderId: string
    customer: { name: string }
    destination: { line1: string, city: string, postalCode: string, country: string }
    parcels: { weightGrams: number }[]
}

const QuoteSchema = z.object({
    quoteId: z.string(),
    carrier: z.string(),
    service: z.enum(['standard', 'express']),
    priceCents: z.number().int(),
    currency: z.literal('EUR'),
    // Without this rule a range has no single correct value, and the model rightly refuses to guess.
    etaDays: z.number().int().describe('Maximum days until delivery.'),
})
type Quote = z.infer<typeof QuoteSchema>

const CarrierQuoteResponse = z.object({
    quote_id: z.string(),
    carrier: z.string(),
    service: z.enum(['standard', 'express']),
    price_cents: z.number().int(),
    currency: z.literal('EUR'),
    // this field always seems to be an integer
    eta_days: z.number().int(),
})

type CarrierRequest = { method: string, url: string, headers: Record<string, string>, body: string }
type CarrierResponse = { status: number, body: unknown }

// Shaped like an HTTP client's error: it carries the request it made and the response it got, so the
// served body is part of the call's data and a remembered builder can compute each quote from it.
class CarrierError extends Error {
    readonly request: CarrierRequest
    readonly response: CarrierResponse

    constructor (message: string, options: { request: CarrierRequest, response: CarrierResponse, cause?: unknown }) {
        super(message, { cause: options.cause })
        this.name = 'CarrierError'
        this.request = options.request
        this.response = options.response
    }
}

class ShippingQuoteClient {
    constructor (
        private readonly baseUrl: string,
        private readonly apiKey: string,
        private readonly accessToken: string,
    ) {}

    @trypatch({
        logging: { logger: createRecordingLogger(logs) },
        timeoutMs: 120_000,
        aiInvestigation: {
            resultSchema: QuoteSchema,
            investigationProvider: {
                provider: 'claude',
                apiKey: anthropicApiKey,
                fetch: createRecordingFetch(exchanges),
            },
            redactConfig: { terms: [carrierApiKey] },
            investigationBehavior: { allowUncertainResult: false },
            memory: { confirmationsRequired: 2 },
            onAiInvestigationEnd: (_ctx, outcome) => {
                investigationEnds.push(outcome)
            },
        },
    })
    async getQuote (order: Order): Promise<Quote> {
        const request: CarrierRequest = {
            method: 'POST',
            url: `${this.baseUrl}/v2/quotes?api_key=${this.apiKey}`,
            headers: { 'content-type': 'application/json', authorization: `Bearer ${this.accessToken}` },
            body: JSON.stringify(order),
        }
        const response = await fetch(request.url, request)
        const body: unknown = await response.json()
        if (!response.ok) {
            throw new CarrierError(`Carrier quote request failed with ${response.status}`, { request, response: { status: response.status, body } })
        }

        const parsed = CarrierQuoteResponse.safeParse(body)
        if (!parsed.success) {
            throw new CarrierError('Carrier quote response did not match the expected schema', {
                request,
                response: { status: response.status, body },
                cause: parsed.error,
            })
        }

        return {
            quoteId: parsed.data.quote_id,
            carrier: parsed.data.carrier,
            service: parsed.data.service,
            priceCents: parsed.data.price_cents,
            currency: parsed.data.currency,
            etaDays: parsed.data.eta_days,
        }
    }
}

// ---- Test ---------------------------------------------------------------------------------

type ServedRemoteQuote = { quote_id: string, price_cents: number, eta_range: { min: number, max: number } }
type CallResult = { orderId: string, quote?: Quote, thrown?: unknown, providerRequests: number, served?: ServedRemoteQuote }

// Three remote orders that fail the same way, each with its own weight and destination, so their quotes differ.
const remoteOrders: Order[] = [
    { orderId: 'ord_3001', customer: { name: 'Maria Santana' }, destination: { line1: 'Calle Triana 40', city: 'Las Palmas de Gran Canaria', postalCode: '35002', country: 'ES' }, parcels: [{ weightGrams: 2300 }] },
    { orderId: 'ord_3002', customer: { name: 'Pedro Alonso' }, destination: { line1: 'Calle del Castillo 12', city: 'Santa Cruz de Tenerife', postalCode: '38002', country: 'ES' }, parcels: [{ weightGrams: 900 }] },
    { orderId: 'ord_3003', customer: { name: 'Lucía Navarro' }, destination: { line1: 'Avenida Mesa y López 7', city: 'Las Palmas de Gran Canaria', postalCode: '35010', country: 'ES' }, parcels: [{ weightGrams: 4100 }] },
]

void describe('claude investigation with memory', () => {
    let stub: CarrierStub

    before(async () => {
        stub = await startCarrierStub(carrierApiKey, carrierAccessToken, apmLog)
    })

    after(async () => {
        await stub.close()
    })

    void it('investigates the first failure, confirms the second and answers the third from memory', { timeout: 360_000 }, async () => {
        const client = new ShippingQuoteClient(stub.baseUrl, carrierApiKey, carrierAccessToken)
        const results: CallResult[] = []

        for (const order of remoteOrders) {
            const requestsBefore = exchanges.length
            const result: CallResult = { orderId: order.orderId, providerRequests: 0 }
            try {
                result.quote = await client.getQuote(order)
            } catch (error) {
                result.thrown = error
            }
            result.providerRequests = exchanges.length - requestsBefore
            result.served = stub.served.at(-1) as ServedRemoteQuote | undefined
            results.push(result)
        }

        const sources = investigationEnds.map(outcome => outcome.source)
        const requestBodies = exchanges.map(exchange => JSON.stringify(exchange.requestBody))
        const reportPath = writeReport('claude-memory', {
            scenario: 'the same remote-route format change hit three times with memory.confirmationsRequired: 2',
            model: (exchanges[0]?.requestBody as { model?: string } | undefined)?.model,
            results,
            sources,
            investigationEnds,
            exchanges,
            logs,
        })

        const color = (format: Parameters<typeof styleText>[0], value: string): string =>
            process.env.NO_COLOR ? value : styleText(format, value, { validateStream: false })
        const label = (value: string): string => color(['bold', 'white'], value)
        const output = (value: unknown): string => color('gray', typeof value === 'string' ? value : inspect(value, { depth: null }))
        console.log(`\n${label('Report:')} ${output(reportPath)}`)
        console.log(`${label('Sources:')} ${output(sources)}`)
        console.log(`${label('Provider requests per call:')} ${output(results.map(result => result.providerRequests))}`)
        console.log(`${label('Returned quotes:')} ${output(results.map(result => result.quote ?? result.thrown))}`)

        for (const result of results) {
            assert.equal(result.thrown, undefined, `getQuote(${result.orderId}) should resolve with a recovered Quote, not reject`)
            assert.ok(result.quote && result.served)
            QuoteSchema.parse(result.quote)
            assert.equal(result.quote.quoteId, result.served.quote_id, `${result.orderId} should get the quote the carrier served for it`)
            assert.equal(result.quote.priceCents, result.served.price_cents)
            assert.ok(
                result.quote.etaDays >= result.served.eta_range.min && result.quote.etaDays <= result.served.eta_range.max,
                `${result.orderId}: etaDays ${result.quote.etaDays} should fall inside eta_range ${result.served.eta_range.min}-${result.served.eta_range.max}`,
            )
        }
        assert.equal(new Set(results.map(result => result.quote?.priceCents)).size, 3, 'the orders should get different prices, so a copied quote would fail')

        assert.deepEqual(sources, ['investigation', 'memoryConfirmation', 'memory'], 'learned, then confirmed once, then trusted')
        assert.ok(results[0] && results[0].providerRequests > 0, 'the first failure should be investigated')
        assert.ok(results[1] && results[1].providerRequests > 0, 'the second failure should get a confirmation turn')
        assert.equal(results[2]?.providerRequests, 0, 'the third failure should be answered from memory without a provider call')

        assert.ok(requestBodies[0]?.includes('Memory expressions are CEL'), 'the first investigation should be asked for a matcher and builder')
        assert.ok(
            requestBodies.slice(results[0]?.providerRequests).some(body => body.includes('A remembered matcher accepted this call')),
            'the second call should be a confirmation turn',
        )
        for (const [index, body] of requestBodies.entries()) {
            assert.ok(!body.includes(carrierApiKey), `request ${index} leaked the carrier API key`)
            assert.ok(!body.includes(carrierAccessToken), `request ${index} leaked the carrier access token`)
        }

        assert.deepEqual(logs.filter(log => log.level === 'error'), [])
    })
})
