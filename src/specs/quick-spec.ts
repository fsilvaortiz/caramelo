/**
 * Quick Spec core — pure, VS Code-free.
 *
 * A quick spec is one LLM run that returns spec.md, plan.md and tasks.md
 * in a single answer (format: specs/013-quick-spec/contracts/
 * llm-output-format.md). This module builds that prompt and parses the
 * answer; nothing is written unless the parse is `ok`.
 */

export const MAX_QUICK_TASKS = 8;

export type QuickSpecParse =
  | { kind: 'ok'; spec: string; plan: string; tasks: string; taskCount: number }
  | { kind: 'too_large'; reason: string }
  | { kind: 'invalid'; problems: string[] };

const FILES = ['spec.md', 'plan.md', 'tasks.md'] as const;
type QuickFile = typeof FILES[number];

const BLOCK_RE = /^===\s*FILE:\s*(\S+)\s*===\s*$/;
const END_RE = /^===\s*END\s*===\s*$/;
const TOO_LARGE_RE = /^===\s*TOO_LARGE\s*===\s*$/;
const TASK_RE = /^\s*- \[ \] T\d{3}\b/;
const PLACEHOLDERS = ['[FEATURE NAME]', 'NEEDS CLARIFICATION', '$ARGUMENTS', '[###-feature-name]'];

/** Removes one code fence wrapping the whole answer (```markdown … ```). */
function stripOuterFence(text: string): string {
  const m = /^\s*```[\w-]*\n([\s\S]*?)\n```\s*$/.exec(text);
  return m ? m[1] : text;
}

export function parseQuickSpecOutput(raw: string): QuickSpecParse {
  const text = stripOuterFence(raw.replace(/\r\n?/g, '\n'));
  const lines = text.split('\n');

  const tooLargeAt = lines.findIndex((l) => TOO_LARGE_RE.test(l));
  if (tooLargeAt >= 0) {
    const reason = lines
      .slice(tooLargeAt + 1)
      .join('\n')
      .split(/^===/m)[0]
      .trim();
    return { kind: 'too_large', reason: reason || 'The change is too large for a quick spec.' };
  }

  const blocks = new Map<string, string[]>();
  const counts = new Map<string, number>();
  let current: string | null = null;
  for (const line of lines) {
    const header = BLOCK_RE.exec(line);
    if (header) {
      current = header[1];
      counts.set(current, (counts.get(current) ?? 0) + 1);
      blocks.set(current, []);
      continue;
    }
    if (END_RE.test(line)) {
      current = null;
      continue;
    }
    if (current) blocks.get(current)!.push(line);
  }

  const problems: string[] = [];
  for (const name of counts.keys()) {
    if (!(FILES as readonly string[]).includes(name)) problems.push(`unexpected block ${name}`);
  }
  const docs: Partial<Record<QuickFile, string>> = {};
  for (const file of FILES) {
    const n = counts.get(file) ?? 0;
    if (n === 0) { problems.push(`missing ${file} block`); continue; }
    if (n > 1) { problems.push(`${file} block appears ${n} times`); continue; }
    const body = blocks.get(file)!.join('\n').trim();
    if (!body) { problems.push(`${file} is empty`); continue; }
    for (const p of PLACEHOLDERS) {
      if (body.includes(p)) problems.push(`${file} still contains the template placeholder "${p}"`);
    }
    docs[file] = body + '\n';
  }

  const taskCount = docs['tasks.md'] ? docs['tasks.md'].split('\n').filter((l) => TASK_RE.test(l)).length : 0;
  if (docs['tasks.md'] && (taskCount < 1 || taskCount > MAX_QUICK_TASKS)) {
    problems.push(`expected 1–${MAX_QUICK_TASKS} tasks, got ${taskCount}`);
  }

  if (problems.length > 0) return { kind: 'invalid', problems };
  return { kind: 'ok', spec: docs['spec.md']!, plan: docs['plan.md']!, tasks: docs['tasks.md']!, taskCount };
}

export interface QuickSpecPromptInput {
  name: string;
  description: string;
  /** Project constitution, when one is set (placeholder constitutions are excluded by the caller). */
  constitution?: string;
  /** Issue text (Jira, GitHub) the spec was created from. */
  issueContext?: string;
  /** True when the provider can call the read-only exploration tools. */
  grounded: boolean;
}

const FORMAT = `Answer with EXACTLY this structure and nothing else:

=== FILE: spec.md ===
# Feature Specification: <short title>

## Problem
<1–3 sentences>

## Intended change
- <1–5 bullets>

## Acceptance
- **FR-001**: <testable requirement>

## Out of scope
- <bullets, or "None">
=== FILE: plan.md ===
# Implementation Plan: <short title>

## Approach
<one short paragraph>

## Files to change
- \`<workspace-relative path>\` — <what changes>

## Risks
- <bullets, or "None">

## Test strategy
- <how the change is verified>
=== FILE: tasks.md ===
# Tasks: <short title>

- [ ] T001 <task, naming the file it changes>
- [ ] T002 [P] <task that can run in parallel with the previous ones>
=== END ===`;

export function buildQuickSpecPrompt(input: QuickSpecPromptInput): { system: string; user: string } {
  const exploration = input.grounded
    ? `Before answering, explore the codebase with your read-only tools (grep, glob, list_dir, file_read) ` +
      `to find the real files involved. Name only paths that exist (or that the change creates). ` +
      `You cannot modify files or run commands — your final answer is the quick spec itself.\n\n`
    : `You cannot see the codebase: infer file paths only from the description and say so in Risks when unsure.\n\n`;

  const system =
    `You write QUICK specs for small changes (bug fixes, small features, refactors) in a spec-driven workflow ` +
    `compatible with GitHub Spec Kit. A quick spec is three SHORT documents: spec.md (≤ ~30 lines), ` +
    `plan.md (≤ ~30 lines) and tasks.md (1–${MAX_QUICK_TASKS} tasks in the checklist format "- [ ] T001 …", ` +
    `"[P]" marks tasks that can run in parallel).\n\n` +
    exploration +
    `If the request needs more than ${MAX_QUICK_TASKS} tasks or contains several independent features, do NOT ` +
    `write a quick spec. Answer only:\n=== TOO_LARGE ===\n<one or two sentences explaining why the full ` +
    `Requirements → Design → Tasks flow is needed>\n\n` +
    `Never leave template placeholders. Respect the project constitution when one is given.\n\n` +
    FORMAT;

  const parts = [`Feature: ${input.name}`, `## Description\n\n${input.description}`];
  if (input.issueContext) parts.push(`## Issue\n\n${input.issueContext}`);
  if (input.constitution) parts.push(`## Project Constitution\n\n${input.constitution}`);
  parts.push('Write the quick spec now.');
  return { system, user: parts.join('\n\n') };
}
