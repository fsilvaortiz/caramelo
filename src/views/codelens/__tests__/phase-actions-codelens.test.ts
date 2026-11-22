import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PhaseActionsCodeLensProvider } from '../phase-actions-codelens.js';

let ws: string;
let specDir: string;

function seed(meta: Record<string, unknown>) {
  fs.writeFileSync(path.join(specDir, '.caramelo-meta.json'), JSON.stringify(meta));
  for (const f of ['spec.md', 'plan.md', 'tasks.md']) fs.writeFileSync(path.join(specDir, f), `# ${f}\n`);
}

function lensCommands(file = 'plan.md'): string[] {
  const provider = new PhaseActionsCodeLensProvider({ fsPath: ws } as never);
  const lenses = provider.provideCodeLenses({ uri: { fsPath: path.join(specDir, file) } } as never);
  provider.dispose();
  return lenses.map((l) => (l as unknown as { command?: { command: string } }).command?.command ?? '');
}

beforeEach(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), 'caramelo-lens-'));
  specDir = path.join(ws, 'specs', 'fix-email');
  fs.mkdirSync(specDir, { recursive: true });
});
afterEach(() => fs.rmSync(ws, { recursive: true, force: true }));

describe('PhaseActionsCodeLensProvider — quick specs', () => {
  it('offers Approve quick spec, Regenerate and Promote on any of the three documents', () => {
    seed({ mode: 'quick', phases: { requirements: 'pending-approval', design: 'pending-approval', tasks: 'pending-approval' } });
    for (const file of ['spec.md', 'plan.md', 'tasks.md']) {
      const cmds = lensCommands(file);
      expect(cmds).toContain('caramelo.approveQuickSpec');
      expect(cmds).toContain('caramelo.generateQuickSpec');
      expect(cmds).toContain('caramelo.promoteQuickSpec');
      expect(cmds).not.toContain('caramelo.approvePhase');
    }
  });

  it('drops Approve once the quick spec is approved', () => {
    seed({ mode: 'quick', phases: { requirements: 'approved', design: 'approved', tasks: 'approved' } });
    const cmds = lensCommands();
    expect(cmds).not.toContain('caramelo.approveQuickSpec');
    expect(cmds).toContain('caramelo.promoteQuickSpec');
  });

  it('keeps the per-phase actions for full specs', () => {
    seed({ phases: { requirements: 'pending-approval', design: 'pending', tasks: 'pending' } });
    const cmds = lensCommands('spec.md');
    expect(cmds).not.toContain('caramelo.approveQuickSpec');
    expect(cmds).not.toContain('caramelo.promoteQuickSpec');
  });
});
