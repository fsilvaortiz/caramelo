import * as fs from 'fs';
import * as path from 'path';
import { META_FILE_NAME, PHASE_FILES } from '../constants.js';
import { isObject, safeJsonParse } from '../utils/safe-json.js';

export type PhaseType = 'requirements' | 'design' | 'tasks';
export type PhaseStatus = 'pending' | 'generating' | 'pending-approval' | 'approved' | 'stale';

export interface SpecPhase {
  type: PhaseType;
  status: PhaseStatus;
  fileName: string;
}

export interface Spec {
  name: string;
  dirPath: string;
  phases: SpecPhase[];
  createdAt: string;
}

interface PhaseStatuses {
  requirements: PhaseStatus;
  design: PhaseStatus;
  tasks: PhaseStatus;
}

const DEFAULT_STATUSES: PhaseStatuses = {
  requirements: 'pending',
  design: 'pending',
  tasks: 'pending',
};

export function parseMetadata(metaPath: string): PhaseStatuses {
  let raw: string;
  try {
    raw = fs.readFileSync(metaPath, 'utf-8');
  } catch {
    return { ...DEFAULT_STATUSES };
  }
  const data = safeJsonParse(raw, isObject);
  const phases = data && isObject(data.phases) ? data.phases : {};
  return { ...DEFAULT_STATUSES, ...phases };
}

/** Rewrites `phases` only; other meta fields (`jira`, `description`, …) are preserved. */
export function writeMetadata(metaPath: string, statuses: PhaseStatuses): void {
  const dir = path.dirname(metaPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  let existing: Record<string, unknown> = {};
  try {
    existing = safeJsonParse(fs.readFileSync(metaPath, 'utf-8'), isObject) ?? {};
  } catch { /* missing file → start fresh */ }
  fs.writeFileSync(metaPath, JSON.stringify({ ...existing, phases: statuses }, null, 2));
}

/** Free-text feature description captured when the spec was created, if any. */
export function readSpecDescription(dirPath: string): string | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dirPath, META_FILE_NAME), 'utf-8');
  } catch {
    return undefined;
  }
  const data = safeJsonParse(raw, isObject);
  const desc = data?.description;
  return typeof desc === 'string' && desc.trim() ? desc.trim() : undefined;
}

export function getPhaseStatus(spec: Spec, phaseType: PhaseType): PhaseStatus {
  return spec.phases.find((p) => p.type === phaseType)?.status ?? 'pending';
}

export function setPhaseStatus(spec: Spec, phaseType: PhaseType, status: PhaseStatus): void {
  const phase = spec.phases.find((p) => p.type === phaseType);
  if (phase) phase.status = status;

  const metaPath = path.join(spec.dirPath, META_FILE_NAME);
  const statuses = parseMetadata(metaPath);
  statuses[phaseType] = status;
  writeMetadata(metaPath, statuses);
}

export type SpecMode = 'quick' | 'full';

function readMeta(dirPath: string): Record<string, unknown> {
  try {
    return safeJsonParse(fs.readFileSync(path.join(dirPath, META_FILE_NAME), 'utf-8'), isObject) ?? {};
  } catch {
    return {};
  }
}

/** A spec's mode from `.caramelo-meta.json`; absent (every pre-013 spec) means `full`. */
export function readSpecMode(dirPath: string): SpecMode {
  return readMeta(dirPath).mode === 'quick' ? 'quick' : 'full';
}

/** True when a quick spec was promoted to the full flow. */
export function wasPromotedFromQuick(dirPath: string): boolean {
  return readMeta(dirPath).promotedFrom === 'quick';
}

/** Sets `mode` (and optionally `promotedFrom`) while keeping every other meta field. */
export function writeSpecMode(dirPath: string, mode: SpecMode, promotedFrom?: 'quick'): void {
  const meta = readMeta(dirPath);
  meta.mode = mode;
  if (promotedFrom) meta.promotedFrom = promotedFrom;
  if (!meta.phases) meta.phases = { ...DEFAULT_STATUSES };
  fs.mkdirSync(dirPath, { recursive: true });
  fs.writeFileSync(path.join(dirPath, META_FILE_NAME), JSON.stringify(meta, null, 2));
}

/** Writes all three phase statuses in ONE meta write (quick specs move them together). */
export function setAllPhaseStatuses(spec: Spec, statuses: PhaseStatus | Record<PhaseType, PhaseStatus>): void {
  const next: Record<PhaseType, PhaseStatus> = typeof statuses === 'string'
    ? { requirements: statuses, design: statuses, tasks: statuses }
    : { ...statuses };
  for (const phase of spec.phases) phase.status = next[phase.type];
  writeMetadata(path.join(spec.dirPath, META_FILE_NAME), next);
}

export function buildSpec(name: string, dirPath: string): Spec {
  const metaPath = path.join(dirPath, META_FILE_NAME);
  const statuses = parseMetadata(metaPath);
  const originalStatuses = { ...statuses };

  const phases: SpecPhase[] = [
    { type: 'requirements', status: statuses.requirements, fileName: PHASE_FILES.requirements },
    { type: 'design', status: statuses.design, fileName: PHASE_FILES.design },
    { type: 'tasks', status: statuses.tasks, fileName: PHASE_FILES.tasks },
  ];

  // If file exists but status is pending, upgrade to pending-approval
  for (const phase of phases) {
    const filePath = path.join(dirPath, phase.fileName);
    if (phase.status === 'pending' && fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf-8').trim();
      if (content.length > 0) {
        phase.status = 'pending-approval';
        statuses[phase.type] = 'pending-approval';
      }
    }
  }

  // Persist any auto-detected upgrades so the UI doesn't have to recompute
  // them on every read and so other readers see a consistent view.
  const changed =
    statuses.requirements !== originalStatuses.requirements ||
    statuses.design !== originalStatuses.design ||
    statuses.tasks !== originalStatuses.tasks;
  if (changed) {
    try {
      writeMetadata(metaPath, statuses);
    } catch {
      // Ignore — persistence is a best-effort optimisation, not required for correctness.
    }
  }

  return { name, dirPath, phases, createdAt: new Date().toISOString() };
}

export const PHASE_ORDER: PhaseType[] = ['requirements', 'design', 'tasks'];

export function markDownstreamStale(spec: Spec, fromPhase: PhaseType): void {
  const fromIndex = PHASE_ORDER.indexOf(fromPhase);
  const metaPath = path.join(spec.dirPath, META_FILE_NAME);
  const statuses = parseMetadata(metaPath);

  for (let i = fromIndex + 1; i < PHASE_ORDER.length; i++) {
    const phaseType = PHASE_ORDER[i];
    if (statuses[phaseType] === 'approved' || statuses[phaseType] === 'pending-approval') {
      statuses[phaseType] = 'stale';
    }
  }
  writeMetadata(metaPath, statuses);

  // Update in-memory spec
  for (const phase of spec.phases) {
    const idx = PHASE_ORDER.indexOf(phase.type);
    if (idx > fromIndex && (phase.status === 'approved' || phase.status === 'pending-approval')) {
      phase.status = 'stale';
    }
  }
}

export function getNextPhase(spec: Spec): PhaseType | null {
  for (const phase of spec.phases) {
    if (phase.status !== 'approved') return phase.type;
  }
  return null;
}

export function getPhaseLabel(type: PhaseType): string {
  switch (type) {
    case 'requirements': return 'Requirements';
    case 'design': return 'Design';
    case 'tasks': return 'Tasks';
  }
}

export function isPhaseUnlocked(spec: Spec, phaseType: PhaseType): boolean {
  const phaseIndex = PHASE_ORDER.indexOf(phaseType);
  if (phaseIndex < 0) return false;
  if (phaseIndex === 0) return true;
  const prevType = PHASE_ORDER[phaseIndex - 1];
  const prev = spec.phases.find((p) => p.type === prevType);
  return prev?.status === 'approved';
}

export function findSpecForFile(filePath: string, specsRoot: string): { specName: string; phaseType: PhaseType } | null {
  const relative = path.relative(specsRoot, filePath);
  const parts = relative.split(path.sep);
  if (parts.length < 2) return null;
  const specName = parts[0];
  const fileName = parts[parts.length - 1];
  for (const [type, file] of Object.entries(PHASE_FILES)) {
    if (fileName === file) return { specName, phaseType: type as PhaseType };
  }
  return null;
}
