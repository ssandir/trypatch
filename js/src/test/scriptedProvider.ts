import type { InvestigationProviderConfig } from '../investigation/aiInvestigation/providers/types'
import { jsonResponse } from './fetch'
import { providerReplySchema, type ProviderReply } from './sharedCases'

export type ProviderName = InvestigationProviderConfig['provider']

type ModelTurn = { text: string } | { toolCalls: { id: string, name: string, input: Record<string, unknown> }[] }

function claudeMessage (turn: ModelTurn): unknown {
    return {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5',
        content: 'text' in turn
            ? [{ type: 'text', text: turn.text }]
            : turn.toolCalls.map(({ id, name, input }) => ({ type: 'tool_use', id, name, input })),
        stop_reason: 'text' in turn ? 'end_turn' : 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
    }
}

function openAiResponse (turn: ModelTurn): unknown {
    return {
        id: 'resp_1',
        object: 'response',
        created_at: 1,
        status: 'completed',
        model: 'gpt-5.5',
        output: 'text' in turn
            ? [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: turn.text, annotations: [] }] }]
            : turn.toolCalls.map(({ id, name, input }) => ({ type: 'function_call', id: `fc_${id}`, call_id: id, name, arguments: JSON.stringify(input), status: 'completed' })),
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    }
}

function chatCompletion (turn: ModelTurn): unknown {
    return {
        id: 'chatcmpl-1',
        object: 'chat.completion',
        created: 1,
        model: 'llama',
        choices: [{
            index: 0,
            message: 'text' in turn
                ? { role: 'assistant', content: turn.text }
                : { role: 'assistant', content: null, tool_calls: turn.toolCalls.map(({ id, name, input }) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(input) } })) },
            finish_reason: 'text' in turn ? 'stop' : 'tool_calls',
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }
}

const RESPONSE_BODY_BUILDERS = {
    'claude': claudeMessage,
    'openai': openAiResponse,
    'openai-compatible': chatCompletion,
} as const satisfies Record<ProviderName, (turn: ModelTurn) => unknown>

function providerConfig (provider: ProviderName, fetchReply: typeof fetch): InvestigationProviderConfig {
    return provider === 'openai-compatible'
        ? { provider, baseURL: 'http://localhost/v1', model: 'llama', supportsStructuredOutputs: true, fetch: fetchReply }
        : { provider, apiKey: 'test-key', fetch: fetchReply }
}

/** A provider that answers each request with the next of `replies`, in its own response format. */
export function scriptedProvider (provider: ProviderName, replies: ProviderReply[]): { config: InvestigationProviderConfig, requestBodies: string[] } {
    const requestBodies: string[] = []

    function toResponse (reply: ProviderReply): Response {
        if ('httpError' in reply) {
            const { status, headers, body } = reply.httpError
            return new Response(body, { status, headers })
        }
        const turn = 'toolCalls' in reply
            ? { toolCalls: reply.toolCalls.map((toolCall, index) => ({ ...toolCall, id: `call_${requestBodies.length}_${index}` })) }
            : { text: 'text' in reply ? reply.text : JSON.stringify(reply.answer) }
        return jsonResponse(RESPONSE_BODY_BUILDERS[provider](turn))
    }

    const fetchReply = (_url: unknown, init?: RequestInit): Promise<Response> => {
        const requestBody = typeof init?.body === 'string' ? init.body : ''
        const reply = replies[requestBodies.length] ?? { httpError: { status: 400, headers: {}, body: 'The case has no more replies' } }
        requestBodies.push(requestBody)
        // A model can only repeat the placeholder it was shown.
        const emailPlaceholder = /\[FR_EMAIL_[0-9a-f]+\]/.exec(requestBody)?.[0] ?? 'no email placeholder in the request'
        return Promise.resolve(toResponse(providerReplySchema.parse(JSON.parse(JSON.stringify(reply).replaceAll('$EMAIL_PLACEHOLDER', emailPlaceholder)))))
    }

    return { config: providerConfig(provider, fetchReply), requestBodies }
}
