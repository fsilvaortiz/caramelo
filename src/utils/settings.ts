import * as vscode from 'vscode';
import { DEFAULT_RETRY_POLICY, type RetryPolicy } from '../providers/retry.js';

const SSE_TIMEOUT_SETTING = 'caramelo.sse.timeoutMs';
const DEFAULT_SSE_TIMEOUT_MS = 300_000;

export function getSseTimeoutMs(): number {
  const raw = vscode.workspace.getConfiguration().get<number>(SSE_TIMEOUT_SETTING);
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 5_000) {
    return DEFAULT_SSE_TIMEOUT_MS;
  }
  return raw;
}

/** Retry policy for LLM requests from `caramelo.retry.*` (specs/009). */
export function getRetryPolicy(): RetryPolicy {
  const cfg = vscode.workspace.getConfiguration();
  const retries = cfg.get<number>('caramelo.retry.maxRetries');
  const maxDelaySeconds = cfg.get<number>('caramelo.retry.maxDelaySeconds');
  return {
    retries: typeof retries === 'number' && Number.isFinite(retries) ? Math.max(0, Math.min(10, Math.floor(retries))) : DEFAULT_RETRY_POLICY.retries,
    maxDelayMs: typeof maxDelaySeconds === 'number' && Number.isFinite(maxDelaySeconds)
      ? Math.max(1, Math.min(300, maxDelaySeconds)) * 1000
      : DEFAULT_RETRY_POLICY.maxDelayMs,
    baseDelayMs: DEFAULT_RETRY_POLICY.baseDelayMs,
  };
}

/** `caramelo.agent.shell`: path or name of the shell for the agent's bash tool; empty = platform default. */
export function getConfiguredShell(): string | undefined {
  const raw = vscode.workspace.getConfiguration().get<string>('caramelo.agent.shell');
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}
