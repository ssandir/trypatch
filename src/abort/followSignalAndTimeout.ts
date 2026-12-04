/** A signal that follows another signal and a timeout until {@link detach} is called, and a function that stops following both. */
export type DetachableSignal = {
    signal: AbortSignal
    detach: () => void
}

/**
 * Returns a signal that aborts when `signal` does (at once if it already has) or after `timeout.ms` with `timeout.reason()`.
 * Unlike `AbortSignal.any`, `detach` stops both, so the signal can bound a wait without cancelling the work that follows.
 */
export function followSignalAndTimeout (
    signal: AbortSignal | undefined,
    timeout: { ms: number | undefined, reason: () => Error },
): DetachableSignal {
    const follower = new AbortController()
    const forwardAbort = (): void => {
        follower.abort(signal?.reason)
    }
    if (signal?.aborted) {
        forwardAbort()
    }
    signal?.addEventListener('abort', forwardAbort, { once: true })
    const timer = timeout.ms === undefined
        ? undefined
        : setTimeout(() => {
            follower.abort(timeout.reason())
        }, timeout.ms)

    return {
        signal: follower.signal,
        detach: () => {
            clearTimeout(timer)
            signal?.removeEventListener('abort', forwardAbort)
        },
    }
}
