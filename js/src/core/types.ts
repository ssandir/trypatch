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

export type McpTool = {
    name: string
    description: string | undefined
    inputSchema: unknown
}

export type ToolCall = {
    /** Left out for a tool that isn't an MCP server's. */
    mcpServer?: string
    name: string
    input: Record<string, unknown>
}

export type ToolReply = { output: unknown } | { error: string }

export type ReadMemoryReply = { value: string | null } | { error: string }

/** What the core asks for next. `core/src/steps/mod.rs` describes each step and its reply. */
export type Step
    = | { type: 'sendHttpRequest' } & HttpRequest
        | { type: 'wait', milliseconds: number }
        | { type: 'acquireLimiterSlot' }
        | { type: 'releaseLimiterSlot' }
        | { type: 'connectMcpServers' }
        | { type: 'runTools', calls: ToolCall[] }
        | { type: 'readMemory', key: string }
        | { type: 'writeMemory', key: string, value: string }
        | { type: 'checkOutcome', outcome: InvestigationOutcome }
        | { type: 'log', level: 'warn', message: string }
        | { type: 'applyOutcome', outcome: InvestigationOutcome, source: OutcomeSource }
        | { type: 'finished' }
        | { type: 'failed', message: string }
