// Real Claude calls against the packed @ssandir/trypatch. Scenario: the carrier is briefly overloaded and
// answers 503 with a `Retry-After` header, three times for three orders. A retry before that time gets 503
// again, so the first investigation has to wait with the built-in `trypatch_builtin_wait` tool before
// picking the retry result tool. With `memory.confirmationsRequired: 2` it remembers that as a builder whose
// step calls the wait tool: the second failure gets a confirmation turn, the third is retried from memory
// without a provider call. The third Retry-After is longer than the first, so only a builder that reads it
// from the error (rather than copying the first wait) gets the third quote.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import { inspect, styleText } from 'node:util'
import { defineTool, trypatch, type ResolvedOutcome } from '@ssandir/trypatch'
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

const WAIT_TOOL_NAME = 'trypatch_builtin_wait'

const carrierApiKey = `ck_live_${randomBytes(12).toString('hex')}`
const carrierAccessToken = `ct_${randomBytes(16).toString('hex')}`

const exchanges: RecordedExchange[] = []
const logs: RecordedLog[] = []
const investigationEnds: ResolvedOutcome[] = []
const retryCalls: { input: unknown, at: string }[] = []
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
    etaDays: z.number().int(),
})
type Quote = z.infer<typeof QuoteSchema>

const CarrierQuoteResponse = z.object({
    quote_id: z.string(),
    carrier: z.string(),
    service: z.enum(['standard', 'express']),
    price_cents: z.number().int(),
    currency: z.literal('EUR'),
    eta_days: z.number().int(),
})

type CarrierRequest = { method: string, url: string, headers: Record<string, string>, body: string }
type CarrierResponse = { status: number, headers: Record<string, string>, body: unknown }

// Shaped like an HTTP client's error: it carries the request it made and the response it got.
class CarrierError extends Error {
    readonly request: CarrierRequest
    readonly response: CarrierResponse

    constructor (message: string, options: { request: CarrierRequest, response: CarrierResponse }) {
        super(message)
        this.name = 'CarrierError'
        this.request = options.request
        this.response = options.response
    }
}

async function sendQuoteRequest (request: CarrierRequest): Promise<Quote> {
    const response = await fetch(request.url, request)
    const body: unknown = await response.json()
    if (!response.ok) {
        throw new CarrierError(`Carrier quote request failed with ${response.status}`, {
            request,
            response: { status: response.status, headers: Object.fromEntries(response.headers), body },
        })
    }

    const parsed = CarrierQuoteResponse.parse(body)
    return {
        quoteId: parsed.quote_id,
        carrier: parsed.carrier,
        service: parsed.service,
        priceCents: parsed.price_cents,
        currency: parsed.currency,
        etaDays: parsed.eta_days,
    }
}

type RetryToolContext = { failedRequests: Map<string, CarrierRequest> }

const failedRequests = new Map<string, CarrierRequest>()

const retryQuoteRequest = defineTool({
    name: 'retryQuoteRequest',
    description: 'Sends the failed carrier quote request for an order again and returns the quote it gets. Fails if the carrier still rejects it.',
    parameters: z.object({ orderId: z.string() }),
    execute: async (input, context: RetryToolContext | undefined): Promise<Quote> => {
        retryCalls.push({ input, at: new Date().toISOString() })
        const request = context?.failedRequests.get(input.orderId)
        if (!request) {
            throw new Error(`No failed quote request recorded for order ${input.orderId}`)
        }
        return await sendQuoteRequest(request)
    },
})

function createGetQuote (baseUrl: string, apiKey: string, accessToken: string): (order: Order) => Promise<Quote> {
    return trypatch({
        logging: { logger: createRecordingLogger(logs) },
        timeoutMs: 120_000,
        aiInvestigation: {
            resultSchema: QuoteSchema,
            investigationProvider: {
                provider: 'claude',
                apiKey: anthropicApiKey,
                fetch: createRecordingFetch(exchanges),
            },
            resultTools: [retryQuoteRequest],
            toolContext: { failedRequests } satisfies RetryToolContext,
            redactConfig: { terms: [carrierApiKey] },
            // The only correct quote is one the carrier serves, so recovery has to go through the retry.
            investigationBehavior: { allowDirectResultCreation: false },
            memory: { confirmationsRequired: 2 },
            onAiInvestigationEnd: (_ctx, outcome) => {
                investigationEnds.push(outcome)
            },
        },
    })(async function getQuote (order: Order): Promise<Quote> {
        const request: CarrierRequest = {
            method: 'POST',
            url: `${baseUrl}/v2/quotes?api_key=${apiKey}`,
            headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
            body: JSON.stringify(order),
        }
        try {
            return await sendQuoteRequest(request)
        } catch (error) {
            failedRequests.set(order.orderId, request)
            throw error
        }
    })
}

// ---- Test ---------------------------------------------------------------------------------

type ToolUse = { type: 'tool_use', name: string, input: unknown }

function toolUses (exchange: RecordedExchange): ToolUse[] {
    const content = (exchange.responseBody as { content?: { type: string }[] } | undefined)?.content ?? []
    return content.filter((block): block is ToolUse => block.type === 'tool_use')
}

type ServedQuote = { quote_id: string, price_cents: number, eta_days: number }
type CallResult = {
    orderId: string
    retryAfterSeconds: number
    quote?: Quote
    thrown?: unknown
    providerRequests: number
    durationMs: number
    served?: ServedQuote
}

// Short, since the investigation must call the wait tool anyway (asserted below). The third is longer than the first,
// and memory retries right after its wait step, so a builder that copied the first wait would retry too early.
const throttledOrders: { retryAfterSeconds: number, order: Order }[] = [
    { retryAfterSeconds: 5, order: { orderId: 'ord_2001', customer: { name: 'Jonas Weber' }, destination: { line1: 'Torstraße 1', city: 'Berlin', postalCode: '10119', country: 'DE' }, parcels: [{ weightGrams: 1200 }] } },
    { retryAfterSeconds: 5, order: { orderId: 'ord_2002', customer: { name: 'Lea Hoffmann' }, destination: { line1: 'Schanzenstraße 5', city: 'Hamburg', postalCode: '20357', country: 'DE' }, parcels: [{ weightGrams: 800 }] } },
    { retryAfterSeconds: 8, order: { orderId: 'ord_2003', customer: { name: 'Emil Schulz' }, destination: { line1: 'Marienplatz 8', city: 'München', postalCode: '80331', country: 'DE' }, parcels: [{ weightGrams: 2600 }] } },
]

void describe('claude investigation with memory of a transient carrier failure', () => {
    let stub: CarrierStub

    before(async () => {
        stub = await startCarrierStub(carrierApiKey, carrierAccessToken, apmLog)
    })

    after(async () => {
        await stub.close()
    })

    void it('waits and retries, confirms the remembered wait-and-retry, then reuses it without a provider call', { timeout: 240_000 }, async () => {
        const getQuote = createGetQuote(stub.baseUrl, carrierApiKey, carrierAccessToken)
        const results: CallResult[] = []

        for (const { retryAfterSeconds, order } of throttledOrders) {
            stub.throttle(retryAfterSeconds)
            const requestsBefore = exchanges.length
            const servedBefore = stub.served.length
            const startedAt = Date.now()
            const result: CallResult = { orderId: order.orderId, retryAfterSeconds, providerRequests: 0, durationMs: 0 }
            try {
                result.quote = await getQuote(order)
            } catch (error) {
                result.thrown = error
            }
            result.durationMs = Date.now() - startedAt
            result.providerRequests = exchanges.length - requestsBefore
            result.served = stub.served.length > servedBefore ? stub.served.at(-1) as ServedQuote : undefined
            results.push(result)
        }

        const sources = investigationEnds.map(outcome => outcome.source)
        const firstCallExchanges = exchanges.slice(0, results[0]?.providerRequests)
        const waitCalls = firstCallExchanges.flatMap(toolUses).filter(toolUse => toolUse.name === WAIT_TOOL_NAME)
        const requestBodies = exchanges.map(exchange => JSON.stringify(exchange.requestBody))
        const learningResponse = JSON.stringify(firstCallExchanges.at(-1)?.responseBody)
        const soft = {
            singleWaitInInvestigation: waitCalls.length === 1,
            builderCallsWaitTool: learningResponse.includes('toolCall') && learningResponse.includes(WAIT_TOOL_NAME),
            builderReadsRetryAfter: learningResponse.includes('retry-after'),
            oneRetryPerCall: retryCalls.length === throttledOrders.length,
        }
        const reportPath = writeReport('claude-memory', {
            scenario: `carrier answers 503 with Retry-After (${throttledOrders.map(entry => entry.retryAfterSeconds).join(', ')}s) three times, with memory.confirmationsRequired: 2`,
            model: (exchanges[0]?.requestBody as { model?: string } | undefined)?.model,
            results,
            sources,
            investigationEnds,
            waitCalls,
            retryCalls,
            apmLog,
            exchanges,
            logs,
            soft,
        })

        const color = (format: Parameters<typeof styleText>[0], value: string): string =>
            process.env.NO_COLOR ? value : styleText(format, value, { validateStream: false })
        const label = (value: string): string => color(['bold', 'white'], value)
        const output = (value: unknown): string => color('gray', typeof value === 'string' ? value : inspect(value, { depth: null }))
        console.log(`\n${label('Report:')} ${output(reportPath)}`)
        console.log(`${label('Sources:')} ${output(sources)}`)
        console.log(`${label('Provider requests per call:')} ${output(results.map(result => result.providerRequests))}${label(', durations (ms):')} ${output(results.map(result => result.durationMs))}`)
        console.log(`${label('Carrier responses:')} ${output(apmLog.map(entry => `${entry.at} ${entry.status}`))}`)
        console.log(`${label('Returned quotes:')} ${output(results.map(result => result.quote ?? result.thrown))}`)
        console.log(`${label('Soft checks:')} ${output(soft)}`)

        // The stub keeps answering 503 until Retry-After has passed, so a served quote means the retry waited long enough.
        for (const result of results) {
            assert.equal(result.thrown, undefined, `getQuote(${result.orderId}) should resolve with the retried Quote, not reject`)
            assert.ok(result.quote, `getQuote(${result.orderId}) should return a quote`)
            assert.ok(result.served, `the carrier should have served a quote to the retry for ${result.orderId}`)
            QuoteSchema.parse(result.quote)
            assert.equal(result.quote.quoteId, result.served.quote_id, `${result.orderId} should get the quote the carrier served for it`)
            assert.equal(result.quote.priceCents, result.served.price_cents)
            assert.equal(result.quote.etaDays, result.served.eta_days)
        }

        assert.deepEqual(sources, ['investigation', 'memoryConfirmation', 'memory'], 'learned, then confirmed once, then trusted')
        assert.ok(results[0] && results[0].providerRequests > 0, 'the first failure should be investigated')
        assert.ok(results[1] && results[1].providerRequests > 0, 'the second failure should get a confirmation turn')
        assert.equal(results[2]?.providerRequests, 0, 'the third failure should be retried from memory without a provider call')
        assert.ok(waitCalls.length > 0, `the first investigation should have called ${WAIT_TOOL_NAME}`)

        assert.ok(exchanges.length > 0 && exchanges.every(exchange => exchange.url.includes('/v1/messages')))
        assert.ok(requestBodies[0]?.includes('TypeScript function: getQuote'), 'the wrapped function\'s name should reach the prompt')
        assert.ok(requestBodies[0]?.includes(WAIT_TOOL_NAME), 'the built-in wait tool should be offered by default')
        assert.ok(requestBodies[0]?.includes('retry-after'), 'the Retry-After header should reach the prompt')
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
