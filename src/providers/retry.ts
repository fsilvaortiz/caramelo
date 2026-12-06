import { NetworkError, isAbortError } from '../errors.js';

/**
 * Bounded retries for transient LLM provider failures (specs/009-provider-
 * retry-resilience). Wraps only the request that obtains the Response, so
 * a stream that already delivered content is never retried (no duplicate
 * output). Native fetch only — no dependency.
 */

export interface RetryPolicy {
  /** Extra attempts after the first one; 0 disables retries. */
  retries: number;
  /** Cap for any single wait, including a server's Retry-After. */
  maxDelayMs: number;
  /** First backoff step; doubles each attempt, with full jitter. */
  baseDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = { retries: 3, maxDelayMs: 30_000, baseDelayMs: 1_000 };

/** Statuses worth retrying: timeouts, rate limits and transient server errors. */
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS.has(status);
}

/** Parses Retry-After (delta-seconds or HTTP date) into milliseconds from `now`. */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(parseFloat(trimmed) * 1000);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - now);
}

/** Exponential backoff with full jitter: random in [0, base·2^attempt], capped. */
export function backoffDelay(attempt: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt);
  return Math.round(random() * ceiling);
}

export interface RetryInfo {
  /** 1-based number of the attempt that just failed. */
  attempt: number;
  /** Total attempts allowed (retries + 1). */
  maxAttempts: number;
  /** HTTP status, or undefined for a network error. */
  status?: number;
  delayMs: number;
  /** True when the wait came from Retry-After and had to be capped. */
  capped: boolean;
}

export interface FetchWithRetryOptions {
  policy: RetryPolicy;
  signal?: AbortSignal;
  onRetry?(info: RetryInfo): void;
  random?: () => number;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface RetriedResponse {
  res: Response;
  /** Attempts made, including the successful (or final) one. */
  attempts: number;
}

function abortError(): Error {
  const err = new Error('This operation was aborted');
  err.name = 'AbortError';
  return err;
}

/** Waits `ms`, rejecting with an AbortError as soon as `signal` aborts. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Calls `send` until it returns a non-retryable response or attempts run
 * out. Returns the last response (possibly non-OK, for the caller's own
 * error handling); rethrows the last NetworkError; never retries aborts.
 */
export async function fetchWithRetry(send: () => Promise<Response>, opts: FetchWithRetryOptions): Promise<RetriedResponse> {
  const maxAttempts = Math.max(0, Math.floor(opts.policy.retries)) + 1;
  const sleep = opts.sleep ?? abortableSleep;
  for (let attempt = 1; ; attempt++) {
    let res: Response | undefined;
    let networkError: unknown;
    try {
      res = await send();
    } catch (err) {
      if (isAbortError(err) || !(err instanceof NetworkError)) throw err;
      networkError = err;
    }

    const retryable = res ? isRetryableStatus(res.status) : true;
    if ((res && (res.ok || !retryable)) || attempt >= maxAttempts) {
      if (res) return { res, attempts: attempt };
      throw networkError;
    }

    const fromHeader = res ? parseRetryAfter(res.headers?.get?.('retry-after')) : undefined;
    const wanted = fromHeader ?? backoffDelay(attempt - 1, opts.policy, opts.random);
    const delayMs = Math.min(wanted, opts.policy.maxDelayMs);
    if (res) await res.body?.cancel().catch(() => { /* already closed */ });
    opts.onRetry?.({
      attempt,
      maxAttempts,
      status: res?.status,
      delayMs,
      capped: fromHeader !== undefined && fromHeader > opts.policy.maxDelayMs,
    });
    await sleep(delayMs, opts.signal);
  }
}

/** A short, actionable sentence for a final failure, by status. */
export function failureHint(status: number | undefined): string {
  if (status === 429) return 'The provider is rate-limiting requests: wait a minute, check your quota, or switch to another provider.';
  if (status !== undefined && status >= 500) return 'The provider is having trouble: try again shortly or switch to another provider.';
  if (status === 408) return 'The request timed out: try again, or check your network or proxy.';
  return 'Check your network connection, proxy settings and the provider endpoint.';
}
