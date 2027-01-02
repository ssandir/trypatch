import type { HttpReply, HttpRequest } from './types'

/** Rejects only when `signal` aborted; any other failure is a reply, because the core decides whether to try again. */
export async function sendHttpRequest (
    { method, url, headers, body }: HttpRequest,
    fetchFromProvider: typeof fetch,
    signal: AbortSignal | undefined,
): Promise<HttpReply> {
    try {
        const response = await fetchFromProvider(url, { method, headers, body, signal: signal ?? null })
        return { response: { status: response.status, headers: [...response.headers], body: await response.text() } }
    } catch (error) {
        signal?.throwIfAborted()
        return { noResponse: describeFetchError(error) }
    }
}

// Node's fetch only says "fetch failed" and puts the reason in `cause`.
function describeFetchError (error: unknown): string {
    return error instanceof Error && error.cause instanceof Error
        ? `${error.message}: ${error.cause.message}`
        : String(error)
}
