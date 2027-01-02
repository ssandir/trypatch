import type { InvestigationOutcome } from '../investigation/aiInvestigation/outcomeSchema'
import type { OutcomeSource } from '../types'

export type HttpRequest = {
    method: string
    url: string
    headers: [name: string, value: string][]
    body: string
}

export type HttpReply
    = | { response: { status: number, headers: [name: string, value: string][], body: string } }
        | { noResponse: string }

/** What the core asks for next. `core/src/steps/mod.rs` describes each step and its reply. */
export type Step
    = | { type: 'sendHttpRequest' } & HttpRequest
        | { type: 'wait', milliseconds: number }
        | { type: 'acquireLimiterSlot' }
        | { type: 'releaseLimiterSlot' }
        | { type: 'log', level: 'warn', message: string }
        | { type: 'applyOutcome', outcome: InvestigationOutcome, source: OutcomeSource }
        | { type: 'finished' }
        | { type: 'failed', message: string }
