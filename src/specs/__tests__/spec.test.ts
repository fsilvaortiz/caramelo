import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { META_FILE_NAME, PHASE_FILES } from '../../constants.js';
import {
  buildSpec,
  getNextPhase,
  getPhaseStatus,
  isPhaseUnlocked,
  markDownstreamStale,
  parseMetadata,
  setPhaseStatus,
  writeMetadata,
  findSpecForFile,
  readSpecDescription,
  readSpecMode,
  writeSpecMode,
  wasPromotedFromQuick,
  setAllPhaseStatuses,
} from '../spec.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caramelo-spec-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('parseMetadata', () => {
  it('returns defaults when file does not exist', () => {
    const result = parseMetadata(path.join(tmpDir, 'missing.json'));
    expect(result).toEqual({ requirements: 'pending', design: 'pending', tasks: 'pending' });
  });

  it('returns defaults when file contains invalid JSON', () => {
    const metaPath = path.join(tmpDir, META_FILE_NAME);
    fs.writeFileSync(metaPath, '{not json');
    const result = parseMetadata(metaPath);
    expect(result).toEqual({ requirements: 'pending', design: 'pending', tasks: 'pending' });
  });

  it('merges persisted phases over defaults', () => {
    const metaPath = path.join(tmpDir, META_FILE_NAME);
    fs.writeFileSync(metaPath, JSON.stringify({ phases: { requirements: 'approved' } }));
    const result = parseMetadata(metaPath);
    expect(result).toEqual({ requirements: 'approved', design: 'pending', tasks: 'pending' });
  });
});

describe('writeMetadata', () => {
  it('creates the target directory if missing', () => {
    const metaPath = path.join(tmpDir, 'nested', 'dir', META_FILE_NAME);
    writeMetadata(metaPath, { requirements: 'approved', design: 'pending', tasks: 'pending' });
    expect(fs.existsSync(metaPath)).toBe(true);
    const saved = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    expect(saved.phases.requirements).toBe('approved');
  });
});

describe('buildSpec', () => {
  it('uses pending statuses when no files exist', () => {
    const spec = buildSpec('feature-a', tmpDir);
    expect(spec.name).toBe('feature-a');
    expect(spec.phases.map((p) => p.status)).toEqual(['pending', 'pending', 'pending']);
  });

  it('upgrades pending phases to pending-approval when the file has content', () => {
    fs.writeFileSync(path.join(tmpDir, PHASE_FILES.requirements), '# Spec content');
    const spec = buildSpec('feature-a', tmpDir);
    expect(getPhaseStatus(spec, 'requirements')).toBe('pending-approval');
  });

  it('persists auto-detected status upgrades to metadata', () => {
    fs.writeFileSync(path.join(tmpDir, PHASE_FILES.requirements), '# Spec content');
    buildSpec('feature-a', tmpDir);
    const saved = parseMetadata(path.join(tmpDir, META_FILE_NAME));
    expect(saved.requirements).toBe('pending-approval');
  });

  it('does not rewrite metadata when nothing changed', () => {
    writeMetadata(path.join(tmpDir, META_FILE_NAME), {
      requirements: 'approved',
      design: 'pending',
      tasks: 'pending',
    });
    const metaPath = path.join(tmpDir, META_FILE_NAME);
    const before = fs.statSync(metaPath).mtimeMs;
    // Wait briefly so a rewrite would show up in mtime.
    const wait = Date.now() + 10;
    while (Date.now() < wait) { /* spin */ }
    buildSpec('feature-a', tmpDir);
    const after = fs.statSync(metaPath).mtimeMs;
    expect(after).toBe(before);
  });

  it('keeps pending when the phase file is empty', () => {
    fs.writeFileSync(path.join(tmpDir, PHASE_FILES.requirements), '   \n  ');
    const spec = buildSpec('feature-a', tmpDir);
    expect(getPhaseStatus(spec, 'requirements')).toBe('pending');
  });

  it('respects approved statuses persisted in metadata', () => {
    writeMetadata(path.join(tmpDir, META_FILE_NAME), {
      requirements: 'approved',
      design: 'pending',
      tasks: 'pending',
    });
    const spec = buildSpec('feature-a', tmpDir);
    expect(getPhaseStatus(spec, 'requirements')).toBe('approved');
  });
});

describe('setPhaseStatus', () => {
  it('updates both the in-memory spec and the metadata file', () => {
    const spec = buildSpec('feature-a', tmpDir);
    setPhaseStatus(spec, 'requirements', 'approved');
    expect(getPhaseStatus(spec, 'requirements')).toBe('approved');
    const persisted = parseMetadata(path.join(tmpDir, META_FILE_NAME));
    expect(persisted.requirements).toBe('approved');
  });
});

describe('markDownstreamStale', () => {
  it('marks approved downstream phases as stale', () => {
    writeMetadata(path.join(tmpDir, META_FILE_NAME), {
      requirements: 'approved',
      design: 'approved',
      tasks: 'approved',
    });
    const spec = buildSpec('feature-a', tmpDir);
    markDownstreamStale(spec, 'requirements');
    expect(getPhaseStatus(spec, 'design')).toBe('stale');
    expect(getPhaseStatus(spec, 'tasks')).toBe('stale');
    expect(getPhaseStatus(spec, 'requirements')).toBe('approved');
  });

  it('does not touch pending downstream phases', () => {
    writeMetadata(path.join(tmpDir, META_FILE_NAME), {
      requirements: 'approved',
      design: 'pending',
      tasks: 'pending',
    });
    const spec = buildSpec('feature-a', tmpDir);
    markDownstreamStale(spec, 'requirements');
    expect(getPhaseStatus(spec, 'design')).toBe('pending');
  });
});

describe('getNextPhase', () => {
  it('returns the first non-approved phase', () => {
    writeMetadata(path.join(tmpDir, META_FILE_NAME), {
      requirements: 'approved',
      design: 'pending',
      tasks: 'pending',
    });
    const spec = buildSpec('feature-a', tmpDir);
    expect(getNextPhase(spec)).toBe('design');
  });

  it('returns null when all phases are approved', () => {
    writeMetadata(path.join(tmpDir, META_FILE_NAME), {
      requirements: 'approved',
      design: 'approved',
      tasks: 'approved',
    });
    const spec = buildSpec('feature-a', tmpDir);
    expect(getNextPhase(spec)).toBeNull();
  });
});

describe('isPhaseUnlocked', () => {
  it('always unlocks the first phase', () => {
    const spec = buildSpec('feature-a', tmpDir);
    expect(isPhaseUnlocked(spec, 'requirements')).toBe(true);
  });

  it('unlocks downstream phase only when the previous is approved', () => {
    writeMetadata(path.join(tmpDir, META_FILE_NAME), {
      requirements: 'pending-approval',
      design: 'pending',
      tasks: 'pending',
    });
    let spec = buildSpec('feature-a', tmpDir);
    expect(isPhaseUnlocked(spec, 'design')).toBe(false);

    setPhaseStatus(spec, 'requirements', 'approved');
    spec = buildSpec('feature-a', tmpDir);
    expect(isPhaseUnlocked(spec, 'design')).toBe(true);
  });

  it('returns false (does not crash) for an unknown phaseType', () => {
    const spec = buildSpec('feature-a', tmpDir);
    // The previous behaviour read spec.phases[-2].status and threw TypeError.
    expect(() => isPhaseUnlocked(spec, 'bogus' as unknown as 'tasks')).not.toThrow();
    expect(isPhaseUnlocked(spec, 'bogus' as unknown as 'tasks')).toBe(false);
  });

  it('locates the previous phase by type even if phases array is reordered', () => {
    writeMetadata(path.join(tmpDir, META_FILE_NAME), {
      requirements: 'approved',
      design: 'pending',
      tasks: 'pending',
    });
    const spec = buildSpec('feature-a', tmpDir);
    // Force a non-canonical order to verify we do not rely on positional index.
    spec.phases.reverse();
    expect(isPhaseUnlocked(spec, 'design')).toBe(true);
  });

  it('returns false when the previous phase is missing from spec.phases', () => {
    const spec = buildSpec('feature-a', tmpDir);
    spec.phases = spec.phases.filter((p) => p.type !== 'requirements');
    expect(isPhaseUnlocked(spec, 'design')).toBe(false);
  });
});

describe('findSpecForFile', () => {
  it('resolves the spec name and phase type for a known phase file', () => {
    const specsRoot = path.join(tmpDir, 'specs');
    const filePath = path.join(specsRoot, 'feature-a', PHASE_FILES.design);
    const result = findSpecForFile(filePath, specsRoot);
    expect(result).toEqual({ specName: 'feature-a', phaseType: 'design' });
  });

  it('returns null for files outside the specs root', () => {
    const specsRoot = path.join(tmpDir, 'specs');
    const filePath = path.join(tmpDir, 'unrelated.md');
    expect(findSpecForFile(filePath, specsRoot)).toBeNull();
  });

  it('returns null for unknown phase files', () => {
    const specsRoot = path.join(tmpDir, 'specs');
    const filePath = path.join(specsRoot, 'feature-a', 'notes.md');
    expect(findSpecForFile(filePath, specsRoot)).toBeNull();
  });
});

describe('metadata preservation', () => {
  const phases = { requirements: 'approved', design: 'pending', tasks: 'pending' } as const;

  it('writeMetadata keeps jira and description fields (regression: Jira link was erased)', () => {
    const metaPath = path.join(tmpDir, META_FILE_NAME);
    const jira = { key: 'PROJ-1', url: 'https://x.atlassian.net/browse/PROJ-1', boardName: 'B' };
    fs.writeFileSync(metaPath, JSON.stringify({ phases: { requirements: 'pending', design: 'pending', tasks: 'pending' }, jira, description: 'Login with SSO' }));

    writeMetadata(metaPath, { ...phases });

    const after = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    expect(after.jira).toEqual(jira);
    expect(after.description).toBe('Login with SSO');
    expect(after.phases).toEqual(phases);
  });

  it('setPhaseStatus keeps the Jira link across a phase transition', () => {
    const metaPath = path.join(tmpDir, META_FILE_NAME);
    fs.writeFileSync(metaPath, JSON.stringify({ phases: { requirements: 'pending', design: 'pending', tasks: 'pending' }, jira: { key: 'PROJ-2' } }));
    const spec = buildSpec('feat', tmpDir);

    setPhaseStatus(spec, 'requirements', 'generating');

    expect(JSON.parse(fs.readFileSync(metaPath, 'utf-8')).jira).toEqual({ key: 'PROJ-2' });
  });

  it('writeMetadata creates the file when it does not exist', () => {
    const metaPath = path.join(tmpDir, 'nested', META_FILE_NAME);
    writeMetadata(metaPath, { ...phases });
    expect(JSON.parse(fs.readFileSync(metaPath, 'utf-8'))).toEqual({ phases });
  });

  it('writeMetadata recovers from a corrupt meta file instead of throwing', () => {
    const metaPath = path.join(tmpDir, META_FILE_NAME);
    fs.writeFileSync(metaPath, '{not json');
    writeMetadata(metaPath, { ...phases });
    expect(JSON.parse(fs.readFileSync(metaPath, 'utf-8'))).toEqual({ phases });
  });
});

describe('readSpecDescription', () => {
  it('returns the trimmed description', () => {
    fs.writeFileSync(path.join(tmpDir, META_FILE_NAME), JSON.stringify({ phases: {}, description: '  Login with SSO \n' }));
    expect(readSpecDescription(tmpDir)).toBe('Login with SSO');
  });

  it('returns undefined when missing, blank, non-string, or the file is absent/corrupt', () => {
    expect(readSpecDescription(tmpDir)).toBeUndefined();
    for (const description of ['', '   ', 42, null]) {
      fs.writeFileSync(path.join(tmpDir, META_FILE_NAME), JSON.stringify({ phases: {}, description }));
      expect(readSpecDescription(tmpDir)).toBeUndefined();
    }
    fs.writeFileSync(path.join(tmpDir, META_FILE_NAME), '{bad');
    expect(readSpecDescription(tmpDir)).toBeUndefined();
  });
});

describe('spec mode (quick specs)', () => {
  it('treats specs without a mode as full', () => {
    writeMetadata(path.join(tmpDir, META_FILE_NAME), { requirements: 'pending', design: 'pending', tasks: 'pending' });
    expect(readSpecMode(tmpDir)).toBe('full');
    expect(readSpecMode(path.join(tmpDir, 'missing'))).toBe('full');
  });

  it('writes the mode without losing other meta fields', () => {
    const metaPath = path.join(tmpDir, META_FILE_NAME);
    fs.writeFileSync(metaPath, JSON.stringify({ phases: { requirements: 'approved', design: 'pending', tasks: 'pending' }, description: 'fix it', jira: { key: 'A-1' } }));
    writeSpecMode(tmpDir, 'quick');
    expect(readSpecMode(tmpDir)).toBe('quick');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    expect(meta).toMatchObject({ description: 'fix it', jira: { key: 'A-1' }, phases: { requirements: 'approved' } });
    expect(wasPromotedFromQuick(tmpDir)).toBe(false);
  });

  it('records promotion', () => {
    writeSpecMode(tmpDir, 'quick');
    writeSpecMode(tmpDir, 'full', 'quick');
    expect(readSpecMode(tmpDir)).toBe('full');
    expect(wasPromotedFromQuick(tmpDir)).toBe(true);
  });

  it('keeps the mode when phase statuses are written afterwards', () => {
    writeSpecMode(tmpDir, 'quick');
    const spec = buildSpec('s', tmpDir);
    setPhaseStatus(spec, 'design', 'approved');
    expect(readSpecMode(tmpDir)).toBe('quick');
  });

  it('setAllPhaseStatuses writes all three phases at once', () => {
    writeSpecMode(tmpDir, 'quick');
    const spec = buildSpec('s', tmpDir);
    setAllPhaseStatuses(spec, 'approved');
    expect(parseMetadata(path.join(tmpDir, META_FILE_NAME))).toEqual({ requirements: 'approved', design: 'approved', tasks: 'approved' });
    expect(spec.phases.every((p) => p.status === 'approved')).toBe(true);
    setAllPhaseStatuses(spec, { requirements: 'pending-approval', design: 'pending', tasks: 'pending' });
    expect(getPhaseStatus(spec, 'requirements')).toBe('pending-approval');
    expect(readSpecMode(tmpDir)).toBe('quick');
  });
});
