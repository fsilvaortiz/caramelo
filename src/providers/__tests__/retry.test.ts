import { describe, it, expect, vi } from 'vitest';
import {
  abortableSleep,
  backoffDelay,
  DEFAULT_RETRY_POLICY,
  failureHint,
  fetchWithRetry,
  isRetryableStatus,
  parseRetryAfter,
  type RetryInfo,
} from '../retry.js';
import { NetworkError } from '../../errors.js';

const response = (status: number, headers: Record<string, string> = {}) =>
  new Response(status === 200 ? 'data: {}\n\n' : 'error', { status, headers });

/** Runs fetchWithRetry with instant, recorded sleeps. */
async function run(statuses: Array<number | 'network'>, policy = DEFAULT_RETRY_POLICY, signal?: AbortSignal) {
  const queue = [...statuses];
  const send = vi.fn(async () => {
    const next = queue.shift();
    if (next === 'network') throw new NetworkError('Fake: request failed', new Error('ECONNRESET'));
    return response(next ?? 200, next === 429 ? { 'retry-after': '2' } : {});
  });
  const sleeps: number[] = [];
  const retries: RetryInfo[] = [];
  const result = await fetchWithRetry(send, {
    policy, signal, random: () => 0.5,
    sleep: async (ms) => { sleeps.push(ms); },
    onRetry: (i) => retries.push(i),
  });
  return { result, send, sleeps, retries };
}

describe('isRetryableStatus', () => {
  it.each([408, 429, 500, 502, 503, 504])('retries %i', (s) => expect(isRetryableStatus(s)).toBe(true));
  it.each([400, 401, 403, 404, 422, 200])('does not retry %i', (s) => expect(isRetryableStatus(s)).toBe(false));
});

describe('parseRetryAfter', () => {
  it('reads delta-seconds', () => expect(parseRetryAfter('3')).toBe(3000));
  it('reads an HTTP date', () => {
    const now = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
    expect(parseRetryAfter('Wed, 21 Oct 2026 07:28:05 GMT', now)).toBe(5000);
  });
  it('ignores garbage and empty values', () => {
    expect(parseRetryAfter('soon')).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});

describe('backoffDelay', () => {
  it('doubles the ceiling per attempt with jitter, capped', () => {
    const p = { retries: 5, baseDelayMs: 1000, maxDelayMs: 5000 };
    expect(backoffDelay(0, p, () => 1)).toBe(1000);
    expect(backoffDelay(2, p, () => 1)).toBe(4000);
    expect(backoffDelay(5, p, () => 1)).toBe(5000);
    expect(backoffDelay(2, p, () => 0.5)).toBe(2000);
  });
});

describe('fetchWithRetry', () => {
  it('returns at once on success', async () => {
    const { result, send, sleeps } = await run([200]);
    expect(result.res.status).toBe(200);
    expect(result.attempts).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it('honours Retry-After on 429 and then succeeds', async () => {
    const { result, sleeps, retries } = await run([429, 200]);
    expect(result.res.status).toBe(200);
    expect(result.attempts).toBe(2);
    expect(sleeps).toEqual([2000]);
    expect(retries[0]).toMatchObject({ attempt: 1, maxAttempts: 4, status: 429, delayMs: 2000, capped: false });
  });

  it('backs off on 5xx and network errors', async () => {
    const { result, sleeps } = await run([503, 'network', 200]);
    expect(result.res.status).toBe(200);
    expect(sleeps).toEqual([500, 1000]);
  });

  it('caps a long Retry-After at maxDelayMs and says so', async () => {
    const send = vi.fn().mockResolvedValueOnce(response(429, { 'retry-after': '600' })).mockResolvedValueOnce(response(200));
    const retries: RetryInfo[] = [];
    const sleeps: number[] = [];
    await fetchWithRetry(send, { policy: DEFAULT_RETRY_POLICY, sleep: async (ms) => { sleeps.push(ms); }, onRetry: (i) => retries.push(i) });
    expect(sleeps).toEqual([30_000]);
    expect(retries[0].capped).toBe(true);
  });

  it.each([400, 401, 403, 404, 422])('never retries %i', async (status) => {
    const { result, send } = await run([status, 200]);
    expect(result.res.status).toBe(status);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('returns the last response when attempts run out', async () => {
    const { result, send } = await run([503, 503, 503, 503, 200]);
    expect(result.res.status).toBe(503);
    expect(result.attempts).toBe(4);
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('rethrows the last network error when attempts run out', async () => {
    await expect(run(['network', 'network'], { ...DEFAULT_RETRY_POLICY, retries: 1 })).rejects.toBeInstanceOf(NetworkError);
  });

  it('retries: 0 disables retrying', async () => {
    const { send } = await run([503, 200], { ...DEFAULT_RETRY_POLICY, retries: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('never retries an abort', async () => {
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    const send = vi.fn().mockRejectedValue(abort);
    await expect(fetchWithRetry(send, { policy: DEFAULT_RETRY_POLICY })).rejects.toBe(abort);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('cancelling during the wait stops at once with no further request', async () => {
    const controller = new AbortController();
    const send = vi.fn().mockResolvedValue(response(503));
    const pending = fetchWithRetry(send, { policy: { ...DEFAULT_RETRY_POLICY, baseDelayMs: 60_000 }, signal: controller.signal, random: () => 1 });
    await new Promise((r) => setTimeout(r, 10));
    const started = Date.now();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('abortableSleep', () => {
  it('rejects immediately when already aborted', async () => {
    const c = new AbortController();
    c.abort();
    await expect(abortableSleep(10_000, c.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('failureHint', () => {
  it('is actionable per status', () => {
    expect(failureHint(429)).toMatch(/rate-limiting/);
    expect(failureHint(503)).toMatch(/switch to another provider/);
    expect(failureHint(undefined)).toMatch(/network/);
  });
});
