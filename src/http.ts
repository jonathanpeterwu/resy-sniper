/**
 * Resilient fetch: per-request timeout + optional retry with exponential
 * backoff on transient errors (429, 502–504).  Respects Retry-After.
 *
 * Caller-supplied AbortSignal is forwarded — if the caller aborts we
 * bail immediately without retrying.
 */

export interface RFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | URLSearchParams | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  retry?: boolean;
  maxRetries?: number;
  retryBaseMs?: number;
  retryOn?: number[];
}

export async function rfetch(
  url: string | URL,
  opts: RFetchOptions = {},
): Promise<Response> {
  const {
    timeoutMs = 10_000,
    retry = false,
    maxRetries = 3,
    retryBaseMs = 1_000,
    retryOn = [429, 502, 503, 504],
    signal: callerSignal,
    method,
    headers,
    body,
  } = opts;

  for (let attempt = 0; ; attempt++) {
    if (callerSignal?.aborted) throw new Error("aborted");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onCallerAbort = () => controller.abort();
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

    try {
      const res = await fetch(url, {
        method,
        headers,
        body,
        signal: controller.signal,
      });

      if (retry && retryOn.includes(res.status) && attempt < maxRetries) {
        const wait = retryDelay(res, attempt, retryBaseMs);
        await sleep(wait);
        continue;
      }
      return res;
    } catch (err) {
      if (callerSignal?.aborted) throw err;
      if (!retry || attempt >= maxRetries) throw err;
      await sleep(retryBaseMs * 2 ** attempt);
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
}

function retryDelay(res: Response, attempt: number, baseMs: number): number {
  const ra = res.headers.get("retry-after");
  if (ra) {
    const sec = Number(ra);
    if (!Number.isNaN(sec)) return sec * 1000;
  }
  return baseMs * 2 ** attempt + Math.random() * 500;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
