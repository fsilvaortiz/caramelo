import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { META_FILE_NAME } from '../../constants.js';
import { buildSpec, readSpecMode, wasPromotedFromQuick, writeSpecMode } from '../../specs/spec.js';
import type { AgentEvent, ProviderToolCallRequest } from '../../agent/types.js';

const channelLines: string[] = [];
vi.mock('../../utils/output-channel.js', () => ({
  getCarameloChannel: () => ({
    appendLine: (l: string) => channelLines.push(l),
    append: () => { /* noop */ },
    show: () => { /* noop */ },
  }),
}));
vi.mock('../../constitution/central-vscode.js', () => ({ ensureCentralConstitutionCurrent: async () => true }));
const hookCalls: string[] = [];
vi.mock('../../speckit/hook-runner-vscode.js', () => ({
  runActionHooks: async (timing: string, action: string) => { hookCalls.push(`${timing}_${action}`); return true; },
}));

import {
  approveQuickSpec,
  generateQuickSpec,
  getQuickSpecNotice,
  promoteQuickSpec,
  QUICK_SPEC_SETTING,
} from '../quick-spec.js';

const OK_ANSWER = [
  '=== FILE: spec.md ===', '# Feature Specification: Fix email case', '', '- **FR-001**: Case-insensitive emails.',
  '=== FILE: plan.md ===', '# Implementation Plan: Fix email case', '', '- `src/auth/login.ts` — lowercase the email',
  '=== FILE: tasks.md ===', '# Tasks', '', '- [ ] T001 Lowercase the email in src/auth/login.ts', '- [ ] T002 [P] Add a test in src/auth/login.test.ts',
  '=== END ===',
].join('\n');

let root: string;
let specDir: string;
let settings: Record<string, unknown>;

/** Minimal SpecWorkspace stand-in backed by a real temp folder. */
const workspace = () => ({
  listSpecs: () => [buildSpec('fix-email', specDir)],
  getConstitution: () => '# Constitution\n\n## I. Test First',
});

function chatProvider(answer: string | Error) {
  const calls: Array<{ system: string; user: string }> = [];
  return {
    calls,
    provider: {
      id: 'fake', displayName: 'Fake',
      capabilities: () => new Set(['streaming']),
      async *chat(messages: Array<{ role: string; content: string }>) {
        calls.push({ system: messages[0].content, user: messages[1].content });
        if (answer instanceof Error) throw answer;
        yield answer.slice(0, 40);
        yield answer.slice(40);
      },
    },
  };
}

function toolProvider(final: string) {
  const requests: ProviderToolCallRequest[] = [];
  return {
    requests,
    provider: {
      id: 'fake-tools', displayName: 'Fake (tools)',
      capabilities: () => new Set(['streaming', 'tool-calling']),
      async *chat() { yield ''; },
      async *chatWithTools(req: ProviderToolCallRequest): AsyncIterable<AgentEvent> {
        requests.push(req);
        if (requests.length === 1) {
          yield { kind: 'tool_call', call: { id: 'c1', name: 'list_dir', arguments: { path: '.' } } };
          yield { kind: 'done', reason: 'stop' };
          return;
        }
        yield { kind: 'text', delta: final };
        yield { kind: 'done', reason: 'stop' };
      },
    },
  };
}

const deps = (provider: unknown) => ({ workspace: workspace() as never, registry: { activeProvider: provider } as never, refresh: vi.fn() });
const meta = () => JSON.parse(fs.readFileSync(path.join(specDir, META_FILE_NAME), 'utf-8'));
const exists = (f: string) => fs.existsSync(path.join(specDir, f));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'caramelo-quick-'));
  specDir = path.join(root, 'specs', 'fix-email');
  fs.mkdirSync(specDir, { recursive: true });
  fs.writeFileSync(path.join(specDir, META_FILE_NAME), JSON.stringify({ phases: { requirements: 'pending', design: 'pending', tasks: 'pending' }, description: 'Login fails with uppercase emails', mode: 'quick' }));
  settings = { 'caramelo.useAgentLoop': true };
  channelLines.length = 0;
  hookCalls.length = 0;
  vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({
    get: (k: string, d?: unknown) => (k in settings ? settings[k] : d),
    update: async () => { /* noop */ },
    inspect: () => undefined,
  } as never);
  (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [{ uri: { fsPath: root } }];
  (vscode.workspace as { isTrusted: boolean }).isTrusted = true;
});

afterEach(() => {
  vi.restoreAllMocks();
  (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('generateQuickSpec — text path (no tool calling)', () => {
  it('writes the three documents in one run and leaves them pending approval', async () => {
    const { provider, calls } = chatProvider(OK_ANSWER);
    expect(await generateQuickSpec('fix-email', deps(provider))).toBe('ok');
    expect(calls).toHaveLength(1);
    expect(calls[0].user).toContain('Login fails with uppercase emails');
    expect(calls[0].user).toContain('## I. Test First');
    expect(fs.readFileSync(path.join(specDir, 'tasks.md'), 'utf-8')).toContain('- [ ] T002 [P] Add a test');
    expect(meta().phases).toEqual({ requirements: 'pending-approval', design: 'pending-approval', tasks: 'pending-approval' });
    expect(meta().mode).toBe('quick');
    expect(hookCalls).toEqual(['before_specify', 'after_tasks']);
    expect(channelLines.join('\n')).toMatch(/without exploring the codebase/);
  });

  it('TOO_LARGE writes nothing, restores the statuses and leaves a notice', async () => {
    const { provider } = chatProvider('=== TOO_LARGE ===\nThis is a whole billing system.');
    expect(await generateQuickSpec('fix-email', deps(provider))).toBe('too_large');
    expect(['spec.md', 'plan.md', 'tasks.md'].some(exists)).toBe(false);
    expect(meta().phases).toEqual({ requirements: 'pending', design: 'pending', tasks: 'pending' });
    expect(getQuickSpecNotice('fix-email')).toEqual({ kind: 'too_large', reason: 'This is a whole billing system.' });
    expect(hookCalls).toEqual(['before_specify']);
  });

  it('an invalid answer writes nothing and reports the problems', async () => {
    const { provider } = chatProvider('=== FILE: spec.md ===\n# Spec\n=== END ===');
    expect(await generateQuickSpec('fix-email', deps(provider))).toBe('invalid');
    expect(exists('spec.md')).toBe(false);
    expect(getQuickSpecNotice('fix-email')).toEqual({ kind: 'invalid', problems: ['missing plan.md block', 'missing tasks.md block'] });
  });

  it('a failed regeneration keeps the previous documents and statuses', async () => {
    expect(await generateQuickSpec('fix-email', deps(chatProvider(OK_ANSWER).provider))).toBe('ok');
    await approveQuickSpec('fix-email', { workspace: workspace() as never });
    expect(await generateQuickSpec('fix-email', deps(chatProvider(new Error('HTTP 500')).provider))).toBe('error');
    expect(fs.readFileSync(path.join(specDir, 'spec.md'), 'utf-8')).toContain('Fix email case');
    expect(meta().phases).toEqual({ requirements: 'approved', design: 'approved', tasks: 'approved' });
    expect(getQuickSpecNotice('fix-email')).toEqual({ kind: 'error', message: 'HTTP 500' });
  });

  it('refuses in an untrusted workspace and when Quick Spec is turned off', async () => {
    const { provider, calls } = chatProvider(OK_ANSWER);
    (vscode.workspace as { isTrusted: boolean }).isTrusted = false;
    expect(await generateQuickSpec('fix-email', deps(provider))).toBe('aborted');
    (vscode.workspace as { isTrusted: boolean }).isTrusted = true;
    settings[QUICK_SPEC_SETTING] = false;
    expect(await generateQuickSpec('fix-email', deps(provider))).toBe('aborted');
    expect(calls).toHaveLength(0);
    expect(exists('spec.md')).toBe(false);
  });
});

describe('generateQuickSpec — grounded (tool calling)', () => {
  it('explores with read-only tools only and writes the final answer', async () => {
    const { provider, requests } = toolProvider(OK_ANSWER);
    expect(await generateQuickSpec('fix-email', deps(provider))).toBe('ok');
    expect(requests.length).toBe(2);
    expect(requests[0].tools.map((t) => t.name).sort()).toEqual(['file_read', 'glob', 'grep', 'list_dir']);
    expect(requests[0].system).toMatch(/grep/);
    expect(exists('plan.md')).toBe(true);
    expect(channelLines.join('\n')).not.toMatch(/without exploring the codebase/);
  });

  it('falls back to plain chat when the agent loop is off', async () => {
    settings['caramelo.useAgentLoop'] = false;
    const { provider, requests } = toolProvider(OK_ANSWER);
    const chat = vi.spyOn(provider, 'chat').mockImplementation(async function* () { yield OK_ANSWER; });
    expect(await generateQuickSpec('fix-email', deps(provider))).toBe('ok');
    expect(requests).toHaveLength(0);
    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe('approveQuickSpec', () => {
  it('approves the three phases in one go', async () => {
    await generateQuickSpec('fix-email', deps(chatProvider(OK_ANSWER).provider));
    const refresh = vi.fn();
    expect(await approveQuickSpec('fix-email', { workspace: workspace() as never, refresh })).toBe(true);
    expect(meta().phases).toEqual({ requirements: 'approved', design: 'approved', tasks: 'approved' });
    expect(refresh).toHaveBeenCalled();
  });

  it('refuses before the documents exist', async () => {
    expect(await approveQuickSpec('fix-email', { workspace: workspace() as never })).toBe(false);
    expect(meta().phases.requirements).toBe('pending');
  });
});

describe('promoteQuickSpec', () => {
  it('switches to the full flow and keeps the documents', async () => {
    await generateQuickSpec('fix-email', deps(chatProvider(OK_ANSWER).provider));
    const before = fs.readFileSync(path.join(specDir, 'plan.md'), 'utf-8');
    expect(promoteQuickSpec('fix-email', { workspace: workspace() as never })).toBe(true);
    expect(readSpecMode(specDir)).toBe('full');
    expect(wasPromotedFromQuick(specDir)).toBe(true);
    expect(meta().phases).toEqual({ requirements: 'pending-approval', design: 'pending-approval', tasks: 'pending-approval' });
    expect(fs.readFileSync(path.join(specDir, 'plan.md'), 'utf-8')).toBe(before);
  });

  it('phases without a document become pending', () => {
    fs.writeFileSync(path.join(specDir, 'spec.md'), '# Spec\n');
    expect(promoteQuickSpec('fix-email', { workspace: workspace() as never })).toBe(true);
    expect(meta().phases).toEqual({ requirements: 'pending-approval', design: 'pending', tasks: 'pending' });
  });

  it('does nothing for a full spec', () => {
    writeSpecMode(specDir, 'full');
    expect(promoteQuickSpec('fix-email', { workspace: workspace() as never })).toBe(false);
    expect(wasPromotedFromQuick(specDir)).toBe(false);
  });
});
