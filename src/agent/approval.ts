import * as vscode from 'vscode';
import type {
  ApprovalContext,
  ApprovalDecision,
  ApprovalPolicy,
  ToolCallApproval,
} from './types.js';
import { checkAutoApproval, suggestRule } from './bash-allowlist.js';
import { currentShell } from './tools/bash.js';
import { getCarameloChannel } from '../utils/output-channel.js';
import { redactString } from '../utils/log.js';

/**
 * Allow everything without prompting. **Tests only** — install this in
 * production and the bash tool will auto-execute arbitrary commands. The
 * `autoAllAllPolicy` below is the user-facing counterpart that still
 * honours bash's always-prompt invariant.
 */
export const autoAllowPolicy: ApprovalPolicy = {
  async decide(calls): Promise<Record<string, ApprovalDecision>> {
    return Object.fromEntries(calls.map((c) => [c.call.id, 'allow'] as const));
  },
};

export interface ApprovalHooks {
  /** Batched-write prompt (auto-reads-batched-writes default policy). */
  confirmWrites(
    writes: ToolCallApproval[],
    ctx: ApprovalContext,
  ): Promise<Record<string, ApprovalDecision>>;
  /** Per-call write prompt (per-call policy). */
  confirmWrite(
    call: ToolCallApproval,
    ctx: ApprovalContext,
  ): Promise<ApprovalDecision>;
  /**
   * Per-call bash prompt. Bash is ALWAYS routed through this regardless
   * of which policy is in force — it's the only tool that can run
   * arbitrary code. The default hook skips the dialog only for what the
   * user explicitly allowed (saved rules, "don't ask again this session",
   * read-only commands inside the workspace) and logs every such call to
   * the Output channel; nothing else runs without a prompt, including in
   * auto-all mode.
   */
  confirmBash(
    call: ToolCallApproval,
    ctx: ApprovalContext,
  ): Promise<ApprovalDecision>;
}

/**
 * Default production policy:
 *  - reads (`readOnly=true`) auto-allowed
 *  - bash ALWAYS goes through `confirmBash` (per-call prompt unless the
 *    user allowed it — see `defaultConfirmBash`)
 *  - other writes batched into a single per-turn approval
 *
 * By default the write approval is the one shared by every agent run in
 * the window (tasks, phase generation, hooks): `caramelo.autoApplyEdits`
 * or the "don't ask again this session" choice — see
 * `isWriteAutoApproved`. Tests can inject their own. Auto-apply NEVER
 * upgrades bash approvals.
 */
export function readOnlyAutoBatchedWritesPolicy(opts: {
  isAutoApplyEnabled?(): boolean;
  setSessionAutoApply?(v: boolean): void;
  hooks?: Partial<ApprovalHooks>;
  /** Override to include non-bash tools in the always-prompt set. */
  alwaysPromptTools?: Set<string>;
} = {}): ApprovalPolicy {
  const isAutoApplyEnabled = opts.isAutoApplyEnabled ?? isWriteAutoApproved;
  const setSessionAutoApply = opts.setSessionAutoApply ?? setSessionWriteApproval;
  const hooks = resolveHooks(opts.hooks, { setSessionAutoApply });
  const alwaysPrompt = opts.alwaysPromptTools ?? new Set(['bash']);

  return {
    async decide(calls, ctx) {
      const out: Record<string, ApprovalDecision> = {};
      const writes: ToolCallApproval[] = [];
      const alwaysPromptCalls: ToolCallApproval[] = [];

      for (const c of calls) {
        if (c.tool.readOnly) out[c.call.id] = 'allow';
        else if (alwaysPrompt.has(c.tool.name)) alwaysPromptCalls.push(c);
        else writes.push(c);
      }

      // Bash (and any other tool in alwaysPrompt): per-call prompt.
      for (const c of alwaysPromptCalls) {
        const d = await hooks.confirmBash(c, ctx);
        out[c.call.id] = d;
        if (d === 'abort') return out;
      }

      if (writes.length === 0) return out;

      if (isAutoApplyEnabled()) {
        for (const w of writes) out[w.call.id] = 'allow';
        return out;
      }

      const decisions = await hooks.confirmWrites(writes, ctx);
      // Missing entries from a custom hook default to 'deny' — safer than
      // 'allow' when the hook is incomplete. An 'abort' from the hook on
      // any one call aborts the whole run (runtime handles the cascade).
      for (const w of writes) out[w.call.id] = decisions[w.call.id] ?? 'deny';
      return out;
    },
  };
}

/**
 * Per-call policy — every non-read call gets its own modal. Used when
 * `caramelo.agent.approval === "per-call"`. Bash still goes through
 * `confirmBash`; other writes use `confirmWrite` (NOT the bash hook —
 * those have different argument shapes).
 */
export function perCallPolicy(opts: {
  hooks?: Partial<ApprovalHooks>;
}): ApprovalPolicy {
  const hooks = resolveHooks(opts.hooks);
  return {
    async decide(calls, ctx) {
      const out: Record<string, ApprovalDecision> = {};
      for (const c of calls) {
        if (c.tool.readOnly) {
          out[c.call.id] = 'allow';
          continue;
        }
        const ask = c.tool.name === 'bash' ? hooks.confirmBash : hooks.confirmWrite;
        const d = await ask(c, ctx);
        out[c.call.id] = d;
        if (d === 'abort') return out;
      }
      return out;
    },
  };
}

/**
 * "Auto-all" — auto-allow reads and writes. **bash still prompts
 * per-call** (no silent auto-execute). Users opt in via
 * `caramelo.agent.approval === "auto-all"` and accept that recoverability
 * relies on the git safety stash.
 */
export function autoAllAllPolicy(opts?: {
  hooks?: Partial<Pick<ApprovalHooks, 'confirmBash'>>;
}): ApprovalPolicy {
  const confirmBash = opts?.hooks?.confirmBash ?? defaultConfirmBash();
  return {
    async decide(calls, ctx) {
      const out: Record<string, ApprovalDecision> = {};
      for (const c of calls) {
        if (c.tool.name === 'bash') {
          const d = await confirmBash(c, ctx);
          out[c.call.id] = d;
          if (d === 'abort') return out;
          continue;
        }
        out[c.call.id] = 'allow';
      }
      return out;
    },
  };
}

// --- Hook resolution + defaults -----------------------------------------

function resolveHooks(
  hooks: Partial<ApprovalHooks> | undefined,
  writeBatchOpts?: { setSessionAutoApply(v: boolean): void },
): ApprovalHooks {
  return {
    confirmWrites:
      hooks?.confirmWrites ??
      defaultConfirmWrites(
        writeBatchOpts ?? { setSessionAutoApply: () => { /* noop */ } },
      ),
    confirmWrite: hooks?.confirmWrite ?? defaultConfirmSingleWrite(),
    confirmBash: hooks?.confirmBash ?? defaultConfirmBash(),
  };
}

// --- Shared write approval ---------------------------------------------

export const AUTO_APPLY_SETTING = 'caramelo.autoApplyEdits';

/**
 * Set by "Don't ask again this session" on any write prompt (tasks, phase
 * generation, hooks, legacy task review). Resets on reload; the
 * persistent switch is `caramelo.autoApplyEdits`.
 */
let sessionAllowWrites = false;

/** Whether agent/task writes may be applied without a prompt right now. */
export function isWriteAutoApproved(): boolean {
  return sessionAllowWrites ||
    vscode.workspace.getConfiguration().get<boolean>(AUTO_APPLY_SETTING, false) === true;
}

export function setSessionWriteApproval(v: boolean): void {
  sessionAllowWrites = v;
}

/** "Always allow in this workspace": sets `caramelo.autoApplyEdits` for the workspace. */
export async function allowWritesInWorkspace(): Promise<void> {
  const hasWorkspace = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
  const target = hasWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  sessionAllowWrites = true;
  try {
    await vscode.workspace.getConfiguration().update(AUTO_APPLY_SETTING, true, target);
    getCarameloChannel().appendLine(`↪ ${AUTO_APPLY_SETTING} enabled for this ${hasWorkspace ? 'workspace' : 'user'}: writes are applied without asking.`);
  } catch (err) {
    getCarameloChannel().appendLine(`✗ could not save ${AUTO_APPLY_SETTING}: ${String(err)} — allowed for this session only.`);
  }
}

/** Test hook: forget every session-scoped approval (writes and bash). */
export function resetSessionApprovals(): void {
  sessionAllowWrites = false;
  sessionAllowAllBash = false;
}

const APPLY_ALL = 'Apply all';
const APPLY_ALL_SESSION = "Don't ask again this session";
export const APPLY_ALWAYS = 'Always allow in this workspace';
const CANCEL_RUN = 'Cancel run';

function defaultConfirmWrites(opts: {
  setSessionAutoApply(v: boolean): void;
}): ApprovalHooks['confirmWrites'] {
  return async (writes) => {
    // Modal dialog (centered) rather than a top-bar QuickPick — user
    // feedback: top-bar QuickPicks feel like the command palette and
    // clash with the extension's "inline UX" preference. The modal also
    // matches the bash-approval shape, so the approval surface is
    // consistent across tool categories.
    const detail = writes.map((w) => `• ${describeWrite(w)}`).join('\n');
    const choice = await vscode.window.showInformationMessage(
      `Caramelo agent proposes ${writes.length} write${writes.length === 1 ? '' : 's'}`,
      {
        modal: true,
        detail:
          `${detail}\n\n` +
          `"${APPLY_ALWAYS}" sets ${AUTO_APPLY_SETTING} for this workspace. ` +
          `Your work stays recoverable through the git safety stash.`,
      },
      APPLY_ALL,
      APPLY_ALL_SESSION,
      APPLY_ALWAYS,
      CANCEL_RUN,
    );
    if (!choice || choice === CANCEL_RUN) {
      return Object.fromEntries(writes.map((w) => [w.call.id, 'abort'] as const));
    }
    if (choice === APPLY_ALL_SESSION) opts.setSessionAutoApply(true);
    if (choice === APPLY_ALWAYS) await allowWritesInWorkspace();
    return Object.fromEntries(writes.map((w) => [w.call.id, 'allow'] as const));
  };
}

export const BASH_ALLOW_LIST_SETTING = 'caramelo.agent.bashAllowList';
export const BASH_READ_ONLY_SETTING = 'caramelo.agent.autoApproveReadOnlyBash';
const RUN_ONCE = 'Run';
const RUN_SESSION = "Run — don't ask again this session";
const SKIP = 'Skip';
const ABORT_RUN = 'Abort run';

/**
 * Set by "Run — don't ask again this session": every later bash call in
 * this VS Code window runs without a prompt. Resets on reload. Each
 * auto-approved call is still logged to the Output channel.
 */
let sessionAllowAllBash = false;

/** Test hook: forget the session-wide bash approval. */
export function resetBashSessionApproval(): void {
  sessionAllowAllBash = false;
}

function readAllowRules(): string[] {
  const raw = vscode.workspace.getConfiguration().get<unknown>(BASH_ALLOW_LIST_SETTING);
  return Array.isArray(raw) ? raw.filter((r): r is string => typeof r === 'string' && r.trim().length > 0) : [];
}

function isReadOnlyAutoApprovalEnabled(): boolean {
  return vscode.workspace.getConfiguration().get<boolean>(BASH_READ_ONLY_SETTING, true) !== false;
}

/** Appends `rule` to the workspace allow-list (user settings when no folder is open). */
async function saveAllowRule(rule: string): Promise<void> {
  const config = vscode.workspace.getConfiguration();
  const hasWorkspace = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
  const target = hasWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  const inspected = config.inspect<string[]>(BASH_ALLOW_LIST_SETTING);
  const current = (hasWorkspace ? inspected?.workspaceValue : inspected?.globalValue) ?? [];
  if (current.includes(rule)) return;
  try {
    await config.update(BASH_ALLOW_LIST_SETTING, [...current, rule], target);
    getCarameloChannel().appendLine(`↪ bash rule saved to ${BASH_ALLOW_LIST_SETTING}: "${redactString(rule)}"`);
  } catch (err) {
    getCarameloChannel().appendLine(`✗ could not save bash rule "${redactString(rule)}": ${String(err)}`);
  }
}

function logAutoApproved(cmd: string, reason: string): void {
  getCarameloChannel().appendLine(`↪ bash auto-approved (${reason}): $ ${redactString(truncate(cmd, 200))}`);
}

function defaultConfirmBash(): ApprovalHooks['confirmBash'] {
  return async (c) => {
    const cmd = String(c.call.arguments.command ?? '(missing)');

    if (sessionAllowAllBash) {
      logAutoApproved(cmd, 'allowed for this session');
      return 'allow';
    }
    const auto = checkAutoApproval(cmd, {
      rules: readAllowRules(),
      allowReadOnly: isReadOnlyAutoApprovalEnabled(),
    });
    if (auto.approved) {
      logAutoApproved(cmd, auto.reason);
      return 'allow';
    }

    const rule = suggestRule(cmd);
    const alwaysAllow = rule ? `Always allow "${truncate(rule, 40)}"` : undefined;
    const cwd = c.call.arguments.cwd ? `  cwd: ${String(c.call.arguments.cwd)}` : '';
    const buttons = [RUN_ONCE, ...(alwaysAllow ? [alwaysAllow] : []), RUN_SESSION, SKIP, ABORT_RUN];
    const choice = await vscode.window.showWarningMessage(
      `Caramelo agent wants to run:\n\n$ ${truncate(cmd, 300)}${cwd}`,
      {
        modal: true,
        detail:
          `Shell: ${currentShell().name}` +
          (rule
            ? `\n\n"Always allow" saves "${rule}" to this workspace's ${BASH_ALLOW_LIST_SETTING} setting; commands starting with it will run without asking.`
            : ''),
      },
      ...buttons,
    );
    if (choice === RUN_ONCE) return 'allow';
    if (alwaysAllow && choice === alwaysAllow && rule) {
      await saveAllowRule(rule);
      return 'allow';
    }
    if (choice === RUN_SESSION) {
      sessionAllowAllBash = true;
      return 'allow';
    }
    if (choice === SKIP) return 'deny';
    return 'abort';
  };
}

function defaultConfirmSingleWrite(): ApprovalHooks['confirmWrite'] {
  return async (c) => {
    const choice = await vscode.window.showWarningMessage(
      `Caramelo agent: ${describeWrite(c)}`,
      { modal: true },
      'Apply',
      'Skip',
      'Abort run',
    );
    if (choice === 'Apply') return 'allow';
    if (choice === 'Skip') return 'deny';
    return 'abort';
  };
}

function describeWrite(c: ToolCallApproval): string {
  const args = c.call.arguments;
  const relPath = (args.path as string) ?? '(unspecified)';
  if (c.tool.name === 'file_write') {
    const size = typeof args.content === 'string' ? args.content.length : 0;
    return `file_write ${relPath} (${size} B${args.overwrite ? ', overwrite' : ''})`;
  }
  if (c.tool.name === 'file_edit') {
    const s = typeof args.search === 'string' ? args.search.length : 0;
    const r = typeof args.replace === 'string' ? args.replace.length : 0;
    return `file_edit ${relPath} (${s} → ${r} B)`;
  }
  return `${c.tool.name} ${relPath}`;
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}
