type McpRequest = { id?: number, method: string, params?: { protocolVersion?: string, cursor?: string, name?: string, arguments?: unknown } }

type ScriptedMcpTool = { name: string, description?: string, call?: (input: unknown) => unknown }

/** An MCP server over HTTP that lists one tool on each page. Pass `fetch` in the server's config. */
export function scriptedMcpServer (tools: ScriptedMcpTool[]): { fetch: typeof fetch, requests: { method: string, headers: Headers }[] } {
    const requests: { method: string, headers: Headers }[] = []

    function answer ({ method, params }: McpRequest): object {
        if (method === 'initialize') {
            return { result: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'scripted', version: '1' } } }
        }
        if (method === 'tools/list') {
            const page = Number(params?.cursor ?? 0)
            const pageTools = tools.slice(page, page + 1).map(({ name, description }) => ({ name, description, inputSchema: { type: 'object' } }))
            return { result: { tools: pageTools, ...page + 1 < tools.length && { nextCursor: String(page + 1) } } }
        }
        if (method === 'tools/call') {
            return { result: tools.find(({ name }) => name === params?.name)?.call?.(params?.arguments) }
        }
        return { error: { code: -32601, message: 'Method not found' } }
    }

    return {
        requests,
        fetch: (_url, init) => {
            const headers = new Headers(init?.headers)
            const request = typeof init?.body === 'string' ? JSON.parse(init.body) as McpRequest : undefined
            requests.push({ method: request?.method ?? String(init?.method), headers })
            if (request?.id === undefined) {
                // Notifications need no answer, and a server may refuse the stream the client asks for with GET.
                return Promise.resolve(new Response(null, { status: request ? 202 : 405 }))
            }
            const message = JSON.stringify({ jsonrpc: '2.0', id: request.id, ...answer(request) })
            return Promise.resolve(new Response(message, { headers: { 'content-type': 'application/json', 'mcp-session-id': 'session-1' } }))
        },
    }
}
