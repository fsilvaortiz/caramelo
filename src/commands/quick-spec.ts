import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { SpecWorkspace } from '../specs/workspace.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { LLMProvider } from '../providers/types.js';
import {
  readSpecDescription,
  readSpecMode,
  setAllPhaseStatuses,
  writeSpecMode,
  type PhaseStatus,
  type PhaseType,
  type Spec,
} from '../specs/spec.js';
import { buildQuickSpecPrompt, parseQuickSpecOutput } from '../specs/quick-spec.js';
import { pickTerminalArtifact } from '../specs/workflow.js';
import { AgentRuntime } from '../agent/runtime.js';
import { buildReadOnlyToolSet } from '../agent/tools/index.js';
import { formatPrologue, pipeToOutputChannel } from '../agent/events.js';
import { readOnlyAutoBatchedWritesPolicy } from '../agent/approval.js';
import { isToolCallingProvider } from '../agent/types.js';
import { runActionHooks } from '../speckit/hook-runner-vscode.js';
import { ensureCentralConstitutionCurrent } from '../constitution/central-vscode.js';
import { showProgress, hideProgress } from '../progress.js';
import { getCarameloChannel } from '../utils/output-channel.js';
import { PHASE_FILES } from '../constants.js';

export const QUICK_SPEC_SETTING = 'caramelo.quickSpec.enabled';

export interface QuickSpecDeps {
  workspace: SpecWorkspace;
  registry: ProviderRegistry;
  /** Refresh the sidebar / CodeLens after state changes. */
  refresh?: () => void;
}

export type QuickSpecResult = 'ok' | 'too_large' | 'invalid' | 'error' | 'aborted';

/**
 * Outcome of the last failed generation per spec, shown inline on the
 * spec card (Principle II: no modal). Cleared on success, promotion or
 * a new generation.
 */
export type QuickSpecNotice =
  | { kind: 'too_large'; reason: string }
  | { kind: 'invalid'; problems: string[] }
  | { kind: 'error'; message: string };

const notices = new Map<string, QuickSpecNotice>();
const generating = new Set<string>();

export function getQuickSpecNotice(specName: string): QuickSpecNotice | undefined {
  return notices.get(specName);
}

export function clearQuickSpecNotice(specName: string): void {
  notices.delete(specName);
}

/** True while a quick spec generation is running for this spec. */
export function isQuickSpecGenerating(specName: string): boolean {
  return generating.has(specName);
}

export function isQuickSpecEnabled(): boolean {
  return vscode.workspace.getConfiguration().get<boolean>(QUICK_SPEC_SETTING, true) !== false;
}

function isAgentLoopEnabled(): boolean {
  return vscode.workspace.getConfiguration().get<boolean>('caramelo.useAgentLoop', true);
}

function getAgentMaxIterations(): number {
  const raw = vscode.workspace.getConfiguration().get<number>('caramelo.agent.maxIterations');
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 15;
  return Math.max(3, Math.min(50, Math.floor(raw)));
}

function findSpec(workspace: SpecWorkspace, specName: string): Spec | undefined {
  return workspace.listSpecs().find((s) => s.name === specName);
}

function currentStatuses(spec: Spec): Record<PhaseType, PhaseStatus> {
  const get = (t: PhaseType) => spec.phases.find((p) => p.type === t)?.status ?? 'pending';
  return { requirements: get('requirements'), design: get('design'), tasks: get('tasks') };
}

/**
 * Generate (or regenerate) the three documents of a quick spec in one
 * LLM run. With a tool-calling provider the agent explores the codebase
 * with read-only tools; otherwise plain chat. Nothing is written unless
 * the answer parses — on failure the previous files and statuses stay.
 */
export async function generateQuickSpec(specName: string, deps: QuickSpecDeps): Promise<QuickSpecResult> {
  const channel = getCarameloChannel();
  const spec = findSpec(deps.workspace, specName);
  if (!spec) {
    vscode.window.showErrorMessage(`Spec "${specName}" not found`);
    return 'error';
  }
  if (!isQuickSpecEnabled()) {
    vscode.window.showWarningMessage(
      `Quick Spec is turned off (${QUICK_SPEC_SETTING}). Promote "${specName}" to a full spec to continue.`,
    );
    return 'aborted';
  }
  if (generating.has(specName)) return 'aborted';
  const provider = deps.registry.activeProvider;
  if (!provider) {
    vscode.window.showWarningMessage('No active LLM provider. Configure one first.');
    vscode.commands.executeCommand('caramelo.selectProvider');
    return 'aborted';
  }
  if (vscode.workspace.isTrusted === false) {
    vscode.window.showWarningMessage(
      'Caramelo: LLM execution is blocked in untrusted workspaces. Trust the workspace to generate specs.',
    );
    return 'aborted';
  }
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!workspaceRoot) return 'aborted';
  if (!(await ensureCentralConstitutionCurrent())) return 'aborted';
  if (!(await runActionHooks('before', 'specify', { workspaceRoot, specName }, deps.registry))) {
    channel.appendLine(`✗ Quick spec "${specName}" cancelled by a failed before_specify hook.`);
    return 'aborted';
  }

  const previous = currentStatuses(spec);
  notices.delete(specName);
  generating.add(specName);
  setAllPhaseStatuses(spec, 'generating');
  deps.refresh?.();

  const abortController = new AbortController();
  showProgress('Generating quick spec…', () => abortController.abort());
  channel.show(true);
  channel.appendLine(`\n${'─'.repeat(60)}`);
  channel.appendLine(`▶ Quick spec — ${specName}`);
  channel.appendLine('─'.repeat(60));

  let result: QuickSpecResult;
  try {
    const grounded = isAgentLoopEnabled() && isToolCallingProvider(provider);
    const issuePath = path.join(spec.dirPath, 'jira-context.md');
    const prompt = buildQuickSpecPrompt({
      name: specName,
      description: readSpecDescription(spec.dirPath) ?? specName,
      constitution: deps.workspace.getConstitution(),
      issueContext: fs.existsSync(issuePath) ? fs.readFileSync(issuePath, 'utf-8') : undefined,
      grounded,
    });

    const answer = grounded
      ? await runGrounded(provider, prompt, workspaceRoot, abortController.signal, channel)
      : await runChat(provider, prompt, abortController.signal, channel);

    if (answer.kind !== 'text') {
      result = answer.kind;
      if (answer.kind === 'error') notices.set(specName, { kind: 'error', message: answer.message });
    } else {
      const parsed = parseQuickSpecOutput(answer.text);
      if (parsed.kind === 'ok') {
        fs.writeFileSync(path.join(spec.dirPath, PHASE_FILES.requirements), parsed.spec, 'utf-8');
        fs.writeFileSync(path.join(spec.dirPath, PHASE_FILES.design), parsed.plan, 'utf-8');
        fs.writeFileSync(path.join(spec.dirPath, PHASE_FILES.tasks), parsed.tasks, 'utf-8');
        setAllPhaseStatuses(spec, 'pending-approval');
        channel.appendLine(`\n✓ Quick spec written: spec.md, plan.md, tasks.md (${parsed.taskCount} task(s)). Review and approve.`);
        result = 'ok';
      } else if (parsed.kind === 'too_large') {
        channel.appendLine(`\n⚠ Too large for a quick spec: ${parsed.reason}`);
        notices.set(specName, parsed);
        result = 'too_large';
      } else {
        channel.appendLine(`\n✗ The model's answer is not a valid quick spec:\n  - ${parsed.problems.join('\n  - ')}`);
        notices.set(specName, parsed);
        result = 'invalid';
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    channel.appendLine(`\n✗ Quick spec failed: ${message}`);
    notices.set(specName, { kind: 'error', message });
    result = abortController.signal.aborted ? 'aborted' : 'error';
  } finally {
    hideProgress();
    generating.delete(specName);
  }

  if (result === 'ok') {
    deps.refresh?.();
    await runActionHooks('after', 'tasks', { workspaceRoot, specName }, deps.registry);
    const doc = await vscode.workspace.openTextDocument(path.join(spec.dirPath, PHASE_FILES.requirements));
    await vscode.window.showTextDocument(doc, { preview: false });
  } else {
    setAllPhaseStatuses(spec, previous);
    deps.refresh?.();
  }
  return result;
}

type Answer = { kind: 'text'; text: string } | { kind: 'aborted' } | { kind: 'error'; message: string };

async function runGrounded(
  provider: LLMProvider,
  prompt: { system: string; user: string },
  workspaceRoot: string,
  signal: AbortSignal,
  channel: vscode.OutputChannel,
): Promise<Answer> {
  const tools = buildReadOnlyToolSet();
  channel.appendLine(formatPrologue({
    providerId: provider.id,
    providerName: provider.displayName,
    model: undefined,
    capabilities: Array.from(provider.capabilities()),
    toolNames: tools.map((t) => t.name),
    approvalMode: 'read-only',
    bashEnabled: false,
    maxIterations: getAgentMaxIterations(),
  }));
  const result = await new AgentRuntime().run(provider, {
    system: prompt.system,
    messages: [{ role: 'user', content: prompt.user }],
    tools,
    approval: readOnlyAutoBatchedWritesPolicy(),
    workspaceRoot,
    signal,
    onEvent: pipeToOutputChannel(channel),
    maxIterations: getAgentMaxIterations(),
  });
  if (result.stopReason === 'cancelled' || result.stopReason === 'aborted_by_user') return { kind: 'aborted' };
  if (result.stopReason === 'error') return { kind: 'error', message: result.error ?? 'unknown provider error' };
  if (result.stopReason === 'max_iterations') {
    return { kind: 'error', message: 'The agent hit the maximum number of iterations before writing the quick spec.' };
  }
  return { kind: 'text', text: pickTerminalArtifact(result.messages) };
}

async function runChat(
  provider: LLMProvider,
  prompt: { system: string; user: string },
  signal: AbortSignal,
  channel: vscode.OutputChannel,
): Promise<Answer> {
  channel.appendLine(
    `↪ provider "${provider.displayName}" has no tool calling (or the agent loop is off) — ` +
    `quick spec generated without exploring the codebase.`,
  );
  let text = '';
  for await (const chunk of provider.chat(
    [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }],
    { signal },
  )) {
    text += chunk;
    channel.append(chunk);
  }
  if (signal.aborted) return { kind: 'aborted' };
  return { kind: 'text', text };
}

/** One explicit approval for the three documents of a quick spec. */
export async function approveQuickSpec(
  specName: string,
  deps: Pick<QuickSpecDeps, 'workspace' | 'refresh'>,
): Promise<boolean> {
  const spec = findSpec(deps.workspace, specName);
  if (!spec) {
    vscode.window.showErrorMessage(`Spec "${specName}" not found`);
    return false;
  }
  const notReady = spec.phases.filter((p) => p.status !== 'pending-approval' && p.status !== 'approved');
  if (notReady.length > 0) {
    vscode.window.showWarningMessage(`Quick spec "${specName}" is not ready to approve — generate it first.`);
    return false;
  }
  setAllPhaseStatuses(spec, 'approved');
  getCarameloChannel().appendLine(`✓ Quick spec "${specName}" approved (requirements, design and tasks).`);
  deps.refresh?.();
  return true;
}

/**
 * Switch a quick spec to the full three-gate flow, keeping its files:
 * each phase whose document exists becomes pending-approval, the rest
 * pending.
 */
export function promoteQuickSpec(specName: string, deps: Pick<QuickSpecDeps, 'workspace' | 'refresh'>): boolean {
  const spec = findSpec(deps.workspace, specName);
  if (!spec) {
    vscode.window.showErrorMessage(`Spec "${specName}" not found`);
    return false;
  }
  if (readSpecMode(spec.dirPath) !== 'quick') return false;
  writeSpecMode(spec.dirPath, 'full', 'quick');
  const status = (t: PhaseType): PhaseStatus =>
    fs.existsSync(path.join(spec.dirPath, PHASE_FILES[t])) ? 'pending-approval' : 'pending';
  setAllPhaseStatuses(spec, { requirements: status('requirements'), design: status('design'), tasks: status('tasks') });
  notices.delete(specName);
  getCarameloChannel().appendLine(`↪ "${specName}" promoted to a full spec — each phase is now approved separately.`);
  deps.refresh?.();
  return true;
}
