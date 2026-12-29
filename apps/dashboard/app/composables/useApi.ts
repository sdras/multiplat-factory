/** What a request that never got an answer says, in the user's terms. */
const UNREACHABLE =
  'The factory server is not answering. Check that `mpf serve` is running, then try again.'

export function useApi() {
  const base = useRuntimeConfig().public.apiBase as string
  async function call<T>(path: string, init?: RequestInit, timeoutMs?: number): Promise<T> {
    const isGet = !init?.method || init.method.toUpperCase() === 'GET'
    let res: Response
    try {
      res = await fetch(`${base}${path}`, {
        ...init,
        // Without a limit a request to a server that went away can hang for minutes, and whatever
        // was waiting on it (a disabled button) hangs with it.
        signal: init?.signal ?? (timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined),
        headers: {
          ...(isGet ? {} : { 'content-type': 'application/json' }),
          ...(init?.headers ?? {}),
        },
      })
    } catch (e) {
      // fetch rejects with a TypeError when nothing answered, and with a TimeoutError at the limit.
      if (e instanceof TypeError || (e as Error).name === 'TimeoutError')
        throw new TypeError(UNREACHABLE, { cause: e })
      throw e
    }
    const body = (await res.json().catch(() => ({}))) as T & { error?: string }
    if (!res.ok) {
      // A dev proxy in front of a stopped server answers 5xx with no JSON body.
      if (res.status >= 502 && res.status <= 504 && !body.error) throw new TypeError(UNREACHABLE)
      throw new Error(body.error ?? `${res.status} ${res.statusText}`)
    }
    return body
  }
  return {
    base,
    get: <T>(path: string, timeoutMs = 60_000) => call<T>(path, undefined, timeoutMs),
    /** `timeoutMs` is opt-in for posts: some (a chat reply) legitimately take a long time. */
    post: <T>(path: string, body?: unknown, timeoutMs?: number) =>
      call<T>(
        path,
        { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) },
        timeoutMs,
      ),
  }
}
