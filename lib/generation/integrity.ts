// ============================================================================
// lib/generation/integrity.ts
//
// Automated data-integrity invariants — scoped per generation/attempt so they
// are meaningful in mixed fixtures. No `server-only` imports, no lib/mongo
// dependency; callable from the reliability suite.
// ============================================================================

export interface IntegrityClass {
  id: string;
  ok: boolean;
  detail?: string;
}

export interface IntegrityReport {
  passCount: number;
  failCount: number;
  failures: IntegrityClass[];
  checks: IntegrityClass[];
}

export interface Row {
  _id: string;
  generationId: string;
  generationAttemptId?: string | null;
  scheduleStatus?: string | null;
  scheduleType?: string | null;
  courseCode?: string | null;
  semesterNo?: number | null;
  dayOfWeek?: number;
  startPeriodNo?: number;
  endPeriodNo?: number;
  sections?: string[] | null;
  sectionIds?: string[] | null;
  staffIds?: string[] | null;
  teachingAssignmentId?: string | null;
  teachingGroupId?: string | null;
}

const isCancelled = (r: Row) => (r.scheduleStatus ?? 'PENDING') === 'CANCELLED';
const sectionKey = (r: Row): string =>
  [...new Set(
    (r.sections && r.sections.length ? r.sections : r.sectionIds && r.sectionIds.length ? r.sectionIds : []).map(String),
  )].sort().join('+') || '—';

export function checkGenerationIntegrity(rowsIn: Row[]): IntegrityReport {
  const rows = rowsIn.filter((r) => !isCancelled(r));
  const failures: IntegrityClass[] = [];
  const checks: IntegrityClass[] = [];
  const add = (id: string, ok: boolean, detail?: string) => {
    const record = { id, ok, detail };
    checks.push(record);
    if (!ok) failures.push(record);
  };

  // 1. No duplicate ids anywhere in the scope.
  const ids = new Set<string>();
  const dupes = new Set<string>();
  for (const r of rowsIn) {
    if (ids.has(r._id)) dupes.add(r._id);
    ids.add(r._id);
  }
  add('no_duplicate_ids', dupes.size === 0, dupes.size ? `duplicate ids: ${[...dupes].join(',')}` : undefined);

  // 2. Generation + attempt references present and shaped.
  const badGen = rowsIn.filter((r) => !r._id || !r.generationId);
  add('generation_references', badGen.length === 0, badGen.length ? `bad rows: ${badGen.map((r) => r._id ?? '(missing)').join(',')}` : undefined);
  const badAttempt = rows.filter((r) =>
    r.generationAttemptId != null && typeof r.generationAttemptId !== 'string');
  add('attempt_shape', badAttempt.length === 0, badAttempt.length ? `bad rows: ${badAttempt.map((r) => r._id).join(',')}` : undefined);

  // 3. Slot ranges.
  const badSlots = rows.filter(
    (r) =>
      !Number.isInteger(r.dayOfWeek) ||
      (r.dayOfWeek ?? 0) < 1 ||
      (r.dayOfWeek ?? 0) > 5 ||
      !Number.isInteger(r.startPeriodNo) ||
      !Number.isInteger(r.endPeriodNo) ||
      (r.startPeriodNo ?? 0) < 1 ||
      (r.endPeriodNo ?? 0) > 6 ||
      (r.endPeriodNo ?? 0) < (r.startPeriodNo ?? 0),
  );
  add('slot_ranges', badSlots.length === 0, badSlots.length ? `bad rows: ${badSlots.map((r) => r._id).join(',')}` : undefined);

  // 4. No duplicate schedule in the same slot for the same assignment/group — exact cell duplication.
  const seen = new Map<string, Row[]>();
  for (const r of rows) {
    const key = [r.teachingAssignmentId ?? r.teachingGroupId ?? '-', r.semesterNo ?? '-', r.dayOfWeek, r.startPeriodNo, r.endPeriodNo].join('|');
    const list = seen.get(key) ?? [];
    list.push(r);
    seen.set(key, list);
  }
  const dupesSame = [...seen.values()].filter((l) => l.length > 1);
  add('no_exact_slot_duplication', dupesSame.length === 0, dupesSame.length ? `duplicates: ${dupesSame.flat().map((r) => r._id).join(',')}` : undefined);

  return {
    passCount: checks.filter((c) => c.ok).length,
    failCount: failures.length,
    failures,
    checks,
  };
}

/** Deep structural fingerprint for before/after comparisons (volatile fields scrubbed). */
export const stableFingerprint = (rows: Array<Record<string, unknown>>): string => {
  const sorted = [...rows].sort((a, b) => String(a._id).localeCompare(String(b._id)));
  const scrub = (r: Record<string, unknown>) => {
    const copy = { ...r };
    for (const key of ['updatedAt', 'createdAt', 'manualMutationFence']) delete copy[key];
    return JSON.stringify(Object.keys(copy).sort().map((k) => [k, copy[k]]));
  };
  return sorted.map(scrub).join('::');
};
