import { describe, it, expect } from 'vitest';
import { buildQuickSpecPrompt, parseQuickSpecOutput, MAX_QUICK_TASKS } from '../quick-spec.js';

const SPEC = '# Feature Specification: Fix email case\n\n## Problem\nLogin fails with uppercase emails.\n\n## Acceptance\n- **FR-001**: Emails are compared case-insensitively.\n';
const PLAN = '# Implementation Plan: Fix email case\n\n## Files to change\n- `src/auth/login.ts` — normalise the email\n';
const tasksWith = (n: number) =>
  '# Tasks: Fix email case\n\n' + Array.from({ length: n }, (_, i) => `- [ ] T00${i + 1} Task ${i + 1} in src/auth/login.ts`).join('\n') + '\n';

const answer = (opts: { spec?: string | null; plan?: string | null; tasks?: string | null; end?: boolean } = {}) => {
  const parts: string[] = [];
  if (opts.spec !== null) parts.push(`=== FILE: spec.md ===\n${opts.spec ?? SPEC}`);
  if (opts.plan !== null) parts.push(`=== FILE: plan.md ===\n${opts.plan ?? PLAN}`);
  if (opts.tasks !== null) parts.push(`=== FILE: tasks.md ===\n${opts.tasks ?? tasksWith(2)}`);
  if (opts.end !== false) parts.push('=== END ===');
  return parts.join('\n');
};

describe('parseQuickSpecOutput', () => {
  it('parses the three documents', () => {
    const r = parseQuickSpecOutput(answer());
    expect(r).toEqual({ kind: 'ok', spec: SPEC.trim() + '\n', plan: PLAN.trim() + '\n', tasks: tasksWith(2).trim() + '\n', taskCount: 2 });
  });

  it('works without the END marker', () => {
    expect(parseQuickSpecOutput(answer({ end: false })).kind).toBe('ok');
  });

  it('ignores a preamble and text after END', () => {
    const r = parseQuickSpecOutput(`Sure! Here is the quick spec.\n\n${answer()}\nLet me know if you need anything else.`);
    expect(r.kind).toBe('ok');
    if (r.kind === 'ok') expect(r.tasks).not.toContain('Let me know');
  });

  it('TOO_LARGE wins over FILE blocks', () => {
    const r = parseQuickSpecOutput(`=== TOO_LARGE ===\nThis is a whole billing system.\n${answer()}`);
    expect(r).toEqual({ kind: 'too_large', reason: 'This is a whole billing system.' });
  });

  it('TOO_LARGE without a reason gets a default one', () => {
    const r = parseQuickSpecOutput('=== TOO_LARGE ===');
    expect(r.kind).toBe('too_large');
    if (r.kind === 'too_large') expect(r.reason.length).toBeGreaterThan(0);
  });

  it('reports a missing block', () => {
    const r = parseQuickSpecOutput(answer({ plan: null }));
    expect(r).toEqual({ kind: 'invalid', problems: ['missing plan.md block'] });
  });

  it('reports a duplicated block', () => {
    const r = parseQuickSpecOutput(answer() + `\n=== FILE: spec.md ===\n${SPEC}`);
    expect(r.kind).toBe('invalid');
    if (r.kind === 'invalid') expect(r.problems).toContain('spec.md block appears 2 times');
  });

  it('reports an unknown block name', () => {
    const r = parseQuickSpecOutput(answer() + '\n=== FILE: notes.md ===\nhi');
    expect(r.kind).toBe('invalid');
    if (r.kind === 'invalid') expect(r.problems).toContain('unexpected block notes.md');
  });

  it('strips a code fence wrapping the whole answer', () => {
    expect(parseQuickSpecOutput('```markdown\n' + answer() + '\n```').kind).toBe('ok');
  });

  it('normalises CRLF', () => {
    const r = parseQuickSpecOutput(answer().replace(/\n/g, '\r\n'));
    expect(r.kind).toBe('ok');
    if (r.kind === 'ok') expect(r.spec).not.toContain('\r');
  });

  it('rejects zero tasks', () => {
    const r = parseQuickSpecOutput(answer({ tasks: '# Tasks\n\nNothing to do.\n' }));
    expect(r).toEqual({ kind: 'invalid', problems: [`expected 1–${MAX_QUICK_TASKS} tasks, got 0`] });
  });

  it(`rejects more than ${MAX_QUICK_TASKS} tasks`, () => {
    const r = parseQuickSpecOutput(answer({ tasks: tasksWith(MAX_QUICK_TASKS + 1) }));
    expect(r.kind).toBe('invalid');
    if (r.kind === 'invalid') expect(r.problems).toEqual([`expected 1–${MAX_QUICK_TASKS} tasks, got ${MAX_QUICK_TASKS + 1}`]);
  });

  it.each([
    ['[FEATURE NAME]', '# Feature Specification: [FEATURE NAME]\n'],
    ['NEEDS CLARIFICATION', '# Spec\n\n- FR-001 [NEEDS CLARIFICATION: auth?]\n'],
    ['$ARGUMENTS', '# Spec\n\n$ARGUMENTS\n'],
  ])('rejects leftover placeholder %s', (marker, spec) => {
    const r = parseQuickSpecOutput(answer({ spec }));
    expect(r.kind).toBe('invalid');
    if (r.kind === 'invalid') expect(r.problems.join(' ')).toContain(marker);
  });

  it('rejects an empty document', () => {
    const r = parseQuickSpecOutput(answer({ plan: '   \n' }));
    expect(r).toEqual({ kind: 'invalid', problems: ['plan.md is empty'] });
  });

  it('reports a plain answer with no blocks', () => {
    const r = parseQuickSpecOutput('I could not do it.');
    expect(r.kind).toBe('invalid');
    if (r.kind === 'invalid') expect(r.problems).toEqual(['missing spec.md block', 'missing plan.md block', 'missing tasks.md block']);
  });
});

describe('buildQuickSpecPrompt', () => {
  const base = { name: 'fix-email-case', description: 'Login fails when the email has uppercase letters', constitution: '# Constitution\n\n## I. Test First' };

  it('includes the description, the constitution and the exact output format', () => {
    const { system, user } = buildQuickSpecPrompt({ ...base, grounded: false });
    expect(user).toContain(base.description);
    expect(user).toContain('## I. Test First');
    for (const marker of ['=== FILE: spec.md ===', '=== FILE: plan.md ===', '=== FILE: tasks.md ===', '=== END ===', '=== TOO_LARGE ===']) {
      expect(system).toContain(marker);
    }
    expect(system).toContain(`1–${MAX_QUICK_TASKS}`);
  });

  it('asks to explore the codebase only when grounded', () => {
    expect(buildQuickSpecPrompt({ ...base, grounded: true }).system).toMatch(/grep/);
    expect(buildQuickSpecPrompt({ ...base, grounded: false }).system).not.toMatch(/grep/);
  });

  it('omits the constitution section when there is none, and includes issue context when given', () => {
    const { user } = buildQuickSpecPrompt({ ...base, constitution: undefined, issueContext: 'JIRA-12: emails', grounded: false });
    expect(user).not.toContain('Project Constitution');
    expect(user).toContain('JIRA-12: emails');
  });
});
