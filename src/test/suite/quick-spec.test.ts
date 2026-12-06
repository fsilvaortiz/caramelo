import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { getApi, installMockProvider } from './helpers/api.js';
import { MockAnthropicServer, taskLine, toolResults, userText, type MessagesRequestBody, type MockTurn } from './helpers/mock-llm-server.js';
import { clearConstitution, readMeta, removeSpec, seedConstitution, seedSpec, workspaceRoot } from './helpers/workspace.js';

/**
 * Quick Spec (specs/013-quick-spec) end to end: real ClaudeProvider →
 * local mock Anthropic server, driven through the same functions the
 * sidebar and commands call.
 */
suite('Quick spec (mock LLM server)', () => {
  const server = new MockAnthropicServer();
  let api: Awaited<ReturnType<typeof getApi>>;
  let providerId: string;
  let previousActive: string | undefined;
  let workspace: unknown;
  const cfg = () => vscode.workspace.getConfiguration();
  const root = () => workspaceRoot();
  const saved = new Map<string, unknown>();
  const SETTINGS: Array<[string, unknown]> = [
    ['caramelo.useAgentLoop', true],
    ['caramelo.autoApplyEdits', true],
    ['caramelo.agent.bashAllowList', ['git --version']],
    ['caramelo.quickSpec.enabled', undefined],
  ];

  suiteSetup(async function () {
    if (process.platform === 'win32') this.skip(); // the scripted LLM uses POSIX commands (ls, pwd); Windows shell support is unit-tested in shell.test.ts
    this.timeout(60_000);
    const endpoint = await server.start();
    api = await getApi();
    previousActive = api.registry.activeProvider?.id;
    const { ClaudeProvider } = await import('../../providers/claude.js');
    const secrets = {
      get: async () => 'test-key',
      store: async () => { /* noop */ },
      delete: async () => { /* noop */ },
      onDidChange: () => ({ dispose: () => { /* noop */ } }),
    };
    const provider = new ClaudeProvider(
      { id: 'e2e-quick-spec', name: 'Claude (mock server)', endpoint, model: 'mock-model', apiKeyId: 'e2e' },
      secrets as never,
    );
    await provider.authenticate();
    providerId = provider.id;
    api.registry.register(provider);
    await api.registry.setActive(providerId);
    for (const [key, value] of SETTINGS) {
      saved.set(key, cfg().inspect(key)?.workspaceValue);
      await cfg().update(key, value, vscode.ConfigurationTarget.Workspace);
    }
    seedConstitution();
    const { SpecWorkspace } = await import('../../specs/workspace.js');
    workspace = new SpecWorkspace(vscode.workspace.workspaceFolders![0].uri);
    fs.mkdirSync(path.join(root(), 'src', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(root(), 'src', 'auth', 'login.ts'), 'export function login(email: string) { return email; }\n');
  });

  suiteTeardown(async () => {
    if (process.platform === 'win32') return;
    for (const [key] of SETTINGS) await cfg().update(key, saved.get(key), vscode.ConfigurationTarget.Workspace);
    try { api.registry.unregister(providerId); } catch { /* ignore */ }
    if (previousActive) await api.registry.setActive(previousActive).catch(() => { /* ignore */ });
    fs.rmSync(path.join(root(), 'src', 'auth'), { recursive: true, force: true });
    fs.rmSync(path.join(root(), 'src', 'quick'), { recursive: true, force: true });
    clearConstitution();
    await server.stop();
  });

  // --- Dialog recorder: every modal, QuickPick and InputBox is a failure here.
  const shown: string[] = [];
  let restore: (() => void) | undefined;
  setup(() => {
    server.reset();
    shown.length = 0;
    type Fn = (...args: unknown[]) => Thenable<unknown>;
    const win = vscode.window as unknown as Record<string, Fn>;
    const originals: Record<string, Fn> = {};
    for (const name of ['showInformationMessage', 'showWarningMessage', 'showErrorMessage']) {
      originals[name] = win[name];
      win[name] = (message: unknown, ...rest: unknown[]) => {
        const opts = rest[0];
        if (typeof opts === 'object' && opts !== null && (opts as { modal?: boolean }).modal) shown.push(`modal: ${String(message)}`);
        return Promise.resolve(undefined);
      };
    }
    for (const name of ['showQuickPick', 'showInputBox']) {
      originals[name] = win[name];
      win[name] = () => { shown.push(name); return Promise.resolve(undefined); };
    }
    restore = () => { for (const [name, fn] of Object.entries(originals)) win[name] = fn; };
  });
  teardown(() => { restore?.(); restore = undefined; });

  const QUICK_ANSWER = [
    '=== FILE: spec.md ===', '# Feature Specification: Fix email case', '', '## Problem', 'Login fails with uppercase emails.', '',
    '## Acceptance', '- **FR-001**: Emails are compared case-insensitively.',
    '=== FILE: plan.md ===', '# Implementation Plan: Fix email case', '', '## Files to change', '- `src/auth/login.ts` — lowercase the email',
    '=== FILE: tasks.md ===', '# Tasks: Fix email case', '',
    '- [ ] T001 Write src/quick/one.txt', '- [ ] T002 [P] Write src/quick/two.txt', '- [ ] T003 [P] Write src/quick/three.txt',
    '=== END ===',
  ].join('\n');

  /** Scripted model: grep → quick spec; task runs write a file + run git --version; converge finds nothing. */
  function llm(opts: { quickAnswer?: string } = {}) {
    return (body: MessagesRequestBody): MockTurn => {
      const answered = toolResults(body).length > 0;
      const task = /^Task: (T\d{3})/.exec(taskLine(body))?.[1];
      if (task) {
        if (answered) return { text: `${task} done.` };
        const file = { T001: 'one', T002: 'two', T003: 'three' }[task] ?? task;
        return { toolUses: [
          { name: 'file_write', input: { path: `src/quick/${file}.txt`, content: `${task}\n` } },
          { name: 'bash', input: { command: 'git --version' } },
        ] };
      }
      if (userText(body).includes('Write the quick spec now')) {
        if (!answered && body.tools?.length) return { toolUse: { name: 'grep', input: { pattern: 'function login' } } };
        return { text: opts.quickAnswer ?? QUICK_ANSWER };
      }
      if ((body.system ?? '').includes('findings')) return { text: '```json\n{"findings": []}\n```' };
      return { text: 'ok' };
    };
  }

  const quick = () => import('../../commands/quick-spec.js');
  const deps = () => ({ workspace: workspace as never, registry: api.registry as never });
  const newQuickSpec = (name: string) =>
    seedSpec({ name: `${name}-${Date.now()}`, meta: { mode: 'quick', description: 'Login fails when the email has uppercase letters' } });

  test('create → generate (grounded) → approve → Run All → converge with no prompts', async function () {
    if (process.platform === 'win32') this.skip();
    this.timeout(90_000);
    const spec = newQuickSpec('quick-flow');
    server.setHandler(llm());
    try {
      const { generateQuickSpec, approveQuickSpec } = await quick();
      assert.strictEqual(await generateQuickSpec(spec.name, deps()), 'ok');

      // Grounded: the first request offered read-only tools only, and grep ran on the real file.
      const first = server.requests[0].body;
      assert.deepStrictEqual((first.tools ?? []).map((t) => t.name).sort(), ['file_read', 'glob', 'grep', 'list_dir']);
      assert.ok(toolResults(server.requests[1].body).join('\n').includes('src/auth/login.ts'), 'grep must have found the real file');
      for (const f of ['spec.md', 'plan.md', 'tasks.md']) assert.ok(fs.existsSync(path.join(spec.dir, f)), `${f} must exist`);
      assert.ok(fs.readFileSync(path.join(spec.dir, 'plan.md'), 'utf-8').includes('src/auth/login.ts'));
      assert.deepStrictEqual(readMeta(spec).phases, { requirements: 'pending-approval', design: 'pending-approval', tasks: 'pending-approval' });
      assert.strictEqual(readMeta(spec).mode, 'quick');

      assert.strictEqual(await approveQuickSpec(spec.name, deps()), true);
      assert.deepStrictEqual(readMeta(spec).phases, { requirements: 'approved', design: 'approved', tasks: 'approved' });

      const { runAllTasks } = await import('../../commands/run-all-tasks.js');
      const summary = await runAllTasks(vscode.Uri.file(path.join(spec.dir, 'tasks.md')), api.registry as never);
      assert.deepStrictEqual(summary, { total: 3, done: 3 });

      const { convergeTasks } = await import('../../commands/converge.js');
      await convergeTasks(spec.name, workspace as never, api.registry as never, { refresh: () => { /* noop */ } });

      assert.deepStrictEqual(shown, [], `no dialog may interrupt the quick flow: ${shown.join(' | ')}`);
      assert.deepStrictEqual(server.requests.filter((r) => r.aborted), []);
      // Spec Kit compatibility (SC-004): only the Spec Kit files plus Caramelo's meta.
      assert.deepStrictEqual(fs.readdirSync(spec.dir).sort(), ['.caramelo-meta.json', 'plan.md', 'spec.md', 'tasks.md']);
    } finally {
      removeSpec(spec);
    }
  });

  test('TOO_LARGE writes nothing and offers the full flow', async function () {
    if (process.platform === 'win32') this.skip();
    this.timeout(30_000);
    const spec = newQuickSpec('quick-too-large');
    server.setHandler(llm({ quickAnswer: '=== TOO_LARGE ===\nThis is a whole billing system.' }));
    try {
      const { generateQuickSpec, getQuickSpecNotice } = await quick();
      assert.strictEqual(await generateQuickSpec(spec.name, deps()), 'too_large');
      assert.ok(!['spec.md', 'plan.md', 'tasks.md'].some((f) => fs.existsSync(path.join(spec.dir, f))), 'nothing may be written');
      assert.deepStrictEqual(getQuickSpecNotice(spec.name), { kind: 'too_large', reason: 'This is a whole billing system.' });
      assert.deepStrictEqual(readMeta(spec).phases, { requirements: 'pending', design: 'pending', tasks: 'pending' });
      assert.deepStrictEqual(shown, []);
    } finally {
      removeSpec(spec);
    }
  });

  test('promote turns it into a full spec with separate gates', async function () {
    if (process.platform === 'win32') this.skip();
    this.timeout(30_000);
    const spec = newQuickSpec('quick-promote');
    server.setHandler(llm());
    try {
      const { generateQuickSpec, promoteQuickSpec } = await quick();
      assert.strictEqual(await generateQuickSpec(spec.name, deps()), 'ok');
      assert.strictEqual(promoteQuickSpec(spec.name, deps()), true);
      assert.strictEqual(readMeta(spec).mode, 'full');
      assert.strictEqual(readMeta(spec).promotedFrom, 'quick');

      const { approvePhase } = await import('../../commands/approve-phase.js');
      await approvePhase(spec.name, 'requirements', workspace as never, { refresh: () => { /* noop */ } });
      assert.deepStrictEqual(readMeta(spec).phases, { requirements: 'approved', design: 'pending-approval', tasks: 'pending-approval' });
      const { buildSpec, isPhaseUnlocked } = await import('../../specs/spec.js');
      assert.strictEqual(isPhaseUnlocked(buildSpec(spec.name, spec.dir), 'design'), true);
    } finally {
      removeSpec(spec);
    }
  });

  test('a provider without tool calling still produces a quick spec', async function () {
    if (process.platform === 'win32') this.skip();
    this.timeout(30_000);
    const spec = newQuickSpec('quick-text');
    const installed = await installMockProvider({ id: 'mock-quick-text', displayName: 'Mock (quick, no tools)' });
    installed.mock.queueReply(QUICK_ANSWER);
    try {
      const { generateQuickSpec } = await quick();
      assert.strictEqual(await generateQuickSpec(spec.name, deps()), 'ok');
      assert.strictEqual(installed.mock.calls.length, 1);
      assert.ok(installed.mock.calls[0].messages[0].content.includes('You cannot see the codebase'));
      assert.ok(fs.existsSync(path.join(spec.dir, 'tasks.md')));
    } finally {
      installed.uninstall();
      await api.registry.setActive(providerId);
      removeSpec(spec);
    }
  });
});
