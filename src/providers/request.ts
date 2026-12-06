import { fetchWithRetry, failureHint } from './retry.js';
import { getRetryPolicy } from '../utils/settings.js';
import { setProgressDetail } from '../progress.js';
import { log } from '../utils/log.js';

/**
 * Runs `send` with the configured retry policy, showing each wait in the
 * status bar and the log. `retries: 0` in options (model validation)
 * skips retrying so health checks stay fast.
 */
export async function sendWithRetry(
  providerName: string,
  send: () => Promise<Response>,
  signal: AbortSignal,
  noRetry = false,
): Promise<{ res: Response; attempts: number }> {
  const policy = noRetry ? { ...getRetryPolicy(), retries: 0 } : getRetryPolicy();
  try {
    return await fetchWithRetry(send, {
      policy,
      signal,
      onRetry: ({ attempt, maxAttempts, status, delayMs, capped }) => {
        const what = status ? `HTTP ${status}` : 'network error';
        const secs = Math.ceil(delayMs / 1000);
        log.warn(
          `${providerName}: ${what} — retrying in ${secs}s (attempt ${attempt + 1}/${maxAttempts})` +
          (capped ? ' (server asked to wait longer; capped by caramelo.retry.maxDelaySeconds)' : ''),
        );
        setProgressDetail(`${what}, retrying in ${secs}s (${attempt + 1}/${maxAttempts})`);
      },
    });
  } finally {
    setProgressDetail(undefined);
  }
}

/** Error text for a final non-OK response, with attempts and a next step. */
export function finalErrorMessage(providerName: string, res: Response, body: string, attempts: number): string {
  const tries = attempts > 1 ? ` (after ${attempts} attempts)` : '';
  const hint = res.status === 401 || res.status === 403 ? '' : ` ${failureHint(res.status)}`;
  return `${providerName}: ${res.status} ${res.statusText}${tries} - ${body}${hint}`;
}
