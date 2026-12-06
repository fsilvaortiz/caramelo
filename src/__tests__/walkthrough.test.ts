import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const root = path.resolve(__dirname, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'));
const walkthrough = pkg.contributes.walkthroughs.find((w: { id: string }) => w.id === 'caramelo.gettingStarted');
const contributed = new Set<string>(pkg.contributes.commands.map((c: { command: string }) => c.command));
/** Commands VS Code generates for the extension's views. */
const viewCommands = new Set<string>(
  Object.values(pkg.contributes.views as Record<string, Array<{ id: string }>>).flat().map((v) => `${v.id}.focus`),
);

type Step = { id: string; description: string; media: { markdown?: string }; completionEvents: string[] };

describe('getting started walkthrough', () => {
  it('exists with four steps', () => {
    expect(walkthrough).toBeDefined();
    expect(walkthrough.steps.map((s: Step) => s.id)).toEqual(['provider', 'constitution', 'firstSpec', 'implement']);
  });

  it('every step has markdown media that exists and is packaged', () => {
    const ignore = fs.readFileSync(path.join(root, '.vscodeignore'), 'utf-8');
    expect(ignore).not.toMatch(/^resources\//m);
    for (const step of walkthrough.steps as Step[]) {
      expect(step.media.markdown, step.id).toBeDefined();
      expect(fs.existsSync(path.join(root, step.media.markdown!)), step.media.markdown).toBe(true);
    }
  });

  it('every command link and completion event names a real command or view', () => {
    for (const step of walkthrough.steps as Step[]) {
      for (const [, cmd] of step.description.matchAll(/\(command:([\w.]+)\)/g)) {
        expect(contributed.has(cmd) || viewCommands.has(cmd), `${step.id}: ${cmd}`).toBe(true);
      }
      for (const ev of step.completionEvents) {
        const [kind, target] = ev.split(':');
        if (kind === 'onCommand') expect(contributed.has(target), `${step.id}: ${ev}`).toBe(true);
        if (kind === 'onView') expect(viewCommands.has(`${target}.focus`), `${step.id}: ${ev}`).toBe(true);
      }
    }
  });

  it('is reachable from the command palette', () => {
    expect(contributed.has('caramelo.getStarted')).toBe(true);
  });
});
