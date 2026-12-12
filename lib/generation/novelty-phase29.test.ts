// ============================================================================
// lib/generation/novelty-phase29.test.ts
//
// PHASE 29 — Production Novelty Architecture Integration Test Suite.
//
// Covers:
//   1. Structural identity invariants & empty/malformed rejection
//   2. Config & input fingerprint stability & sensitivity
//   3. Complete history retrieval (dedup-before-limit + legacy compatibility)
//   4. Strict 8-step fail-closed novelty gate & 20% boundary
//   5. History-aware 16-attempt solver search, reproducibility & exhaustion
//   6. Concurrency-safe uniqueness: 2, 5, and 10 concurrent requests (including
//      <20% different-identity race, reservation expiry/recovery, commit fencing)
//   7. GenerationWorker end-to-end novelty integration & structured error codes
//   8. Performance metrics (median, p95, max, nodes, attempts, reservation wait)
//
// Pure in-memory (no MongoDB mutations, no published baseline touched).
// Outputs raw JSON + run log for Phase 29 deliverables.
// ============================================================================

import { writeFileSync } from 'node:fs';
import { computeStructuralIdentityV1 } from './structural-identity.ts';
import {
  computeConfigFingerprintV1,
  computeInputFingerprintV1,
  computeLegacyUniverseSignatureV1,
} from './fingerprints.ts';
import {
  buildComparableHistorySnapshot,
  evaluateNoveltyGate,
  PRODUCTION_NOVELTY_THRESHOLD_PERCENT,
} from './novelty-gate.ts';
import { InMemoryNoveltyReservationStore } from './novelty-reservation.ts';
import { compareSchedules, type ComparablePlacement } from './diversity.ts';
import {
  buildScheduleIntegrityContext,
  validateScheduleIntegrity,
  type ScheduleIntegrityResult,
} from './schedule-integrity.ts';
import {
  solveTimetable,
  type SolverInput,
  type PlacedSchedule,
  type TimeSlotRef,
  type SemesterRef,
  type SectionRef,
  type TeachingAssignmentRef,
  type CourseMeetingRequirementRef,
} from '../timetable/solver.ts';
import {
  GenerationWorker,
  type PersistencePort,
  type GenerationDoc,
  type AttemptScopedScheduleRow,
} from './worker.ts';

let passed = 0;
let failed = 0;
const logs: string[] = [];

function log(msg: string): void {
  logs.push(msg);
  console.log(msg);
}

function assert(cond: boolean, name: string, detail = ''): void {
  if (cond) {
    passed++;
    log(`PASS ${name}${detail ? ` (${detail})` : ''}`);
  } else {
    failed++;
    log(`FAIL ${name}${detail ? ` (${detail})` : ''}`);
  }
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[Math.max(0, idx)].toFixed(2));
}

// ---------------------------------------------------------------------------
// Realistic multi-section / multi-course / lab SolverInput fixture
// ---------------------------------------------------------------------------
function buildRealisticSolverInput(generationId = 'gen-p29-test'): SolverInput {
  const timeSlots: TimeSlotRef[] = Array.from({ length: 6 }, (_, i) => ({
    _id: `slot-${i + 1}`,
    periodNo: i + 1,
    startTime: `${8 + i}:00`,
    endTime: `${9 + i}:00`,
    displayOrder: i + 1,
  }));

  const semesters = new Map<string, SemesterRef>([
    ['sem-1', { _id: 'sem-1', semesterNo: 1 }],
  ]);
  const sections = new Map<string, SectionRef>([
    ['sec-A', { _id: 'sec-A', sectionName: 'A' }],
    ['sec-B', { _id: 'sec-B', sectionName: 'B' }],
  ]);

  const courses = [
    { _id: 'c-101', courseCode: 'CS-101', courseName: 'Programming', semesterId: 'sem-1', semesterNo: 1, isRequired: true },
    { _id: 'c-102', courseCode: 'CS-102', courseName: 'Discrete Math', semesterId: 'sem-1', semesterNo: 1, isRequired: true },
    { _id: 'c-103', courseCode: 'CS-103', courseName: 'Digital Logic', semesterId: 'sem-1', semesterNo: 1, isRequired: true },
    { _id: 'c-104', courseCode: 'CS-104', courseName: 'English', semesterId: 'sem-1', semesterNo: 1, isRequired: true },
    { _id: 'c-105', courseCode: 'CS-105', courseName: 'Calculus', semesterId: 'sem-1', semesterNo: 1, isRequired: true },
  ];

  const assignments: TeachingAssignmentRef[] = [];
  let aid = 1;
  for (const sec of sections.values()) {
    for (let ci = 0; ci < courses.length; ci++) {
      const course = courses[ci];
      const staffId = `staff-${ci + 1}-${sec._id}`;
      assignments.push({
        _id: `ta-${aid++}`,
        courseId: course._id,
        course,
        staffId,
        staff: { _id: staffId, staffName: `Lecturer ${staffId}` },
        sectionId: sec._id,
        section: sec,
        assignmentStatus: 'ACTIVE',
      });
    }
  }

  const requirementsByCourse = new Map<string, CourseMeetingRequirementRef[]>([
    [
      'c-101',
      [
        { _id: 'cmr-1', courseId: 'c-101', meetingType: 'LECTURE', sessionsPerWeek: 2, periodsPerSession: 1 },
        { _id: 'cmr-2', courseId: 'c-101', meetingType: 'LAB', sessionsPerWeek: 1, periodsPerSession: 2 },
      ],
    ],
    ['c-102', [{ _id: 'cmr-3', courseId: 'c-102', meetingType: 'LECTURE', sessionsPerWeek: 3, periodsPerSession: 1 }]],
    ['c-103', [{ _id: 'cmr-4', courseId: 'c-103', meetingType: 'LECTURE', sessionsPerWeek: 2, periodsPerSession: 1 }]],
    ['c-104', [{ _id: 'cmr-5', courseId: 'c-104', meetingType: 'LECTURE', sessionsPerWeek: 2, periodsPerSession: 1 }]],
    ['c-105', [{ _id: 'cmr-6', courseId: 'c-105', meetingType: 'LECTURE', sessionsPerWeek: 3, periodsPerSession: 1 }]],
  ]);

  return {
    generationId,
    scope: new Map([['sem-1', new Set(['sec-A', 'sec-B'])]]),
    assignments,
    groupMembersByGroup: new Map(),
    requirementsByCourse,
    timeSlots,
    semesters,
    sections,
  };
}

function mkSyntheticRow(i: number, overrides: Partial<ComparablePlacement> = {}): ComparablePlacement {
  const day = 1 + (i % 5);
  const period = 1 + (i % 6);
  return {
    scheduleType: 'COURSE',
    meetingType: i % 5 === 0 ? 'LAB' : 'LECTURE',
    courseCode: `CS-${100 + (i % 4)}`,
    sectionIds: [`sec-${i % 2 === 0 ? 'A' : 'B'}`],
    staffIds: [`staff-${i % 3}`],
    semesterId: 'sem-1',
    semesterNo: 1,
    teachingAssignmentId: `ta-${i % 4}`,
    teachingGroupId: null,
    dayOfWeek: day,
    startPeriodNo: period,
    endPeriodNo: period,
    roomId: `room-${i % 2}`,
    roomNumber: `R${i % 2}`,
    electiveGroup: null,
    ...overrides,
  };
}

const OK_INTEGRITY: ScheduleIntegrityResult = {
  ok: true,
  checkedRows: 20,
  checkedStaffSlots: 20,
  issues: [],
};

// Minimal in-memory PersistencePort for GenerationWorker end-to-end tests
class FakeWorkerPort implements PersistencePort {
  docs = new Map<string, GenerationDoc>();
  schedules = new Map<string, AttemptScopedScheduleRow[]>();

  constructor(initial: GenerationDoc[]) {
    for (const d of initial) this.docs.set(d._id, { ...d });
  }
  async claimGeneration(p: Parameters<PersistencePort['claimGeneration']>[0]) {
    const d = this.docs.get(p.generationId);
    if (!d) return { ok: false as const, reason: 'not_found' as const };
    if (!p.expectedStatuses.includes(d.status)) return { ok: false as const, reason: 'not_claimable' as const };
    const updated: GenerationDoc = {
      ...d,
      status: 'GENERATING',
      generationAttemptId: p.attemptId,
      leaseExpiresAt: p.leaseExpiresAt,
      persistenceStatus: 'CLAIMED',
      startedAt: new Date(),
    };
    this.docs.set(d._id, updated);
    return { ok: true as const, doc: updated };
  }
  async markSolving(p: Parameters<PersistencePort['markSolving']>[0]) {
    const d = this.docs.get(p.generationId);
    if (!d) return { ok: false as const, reason: 'not_found' as const };
    d.persistenceStatus = 'SOLVING';
    return { ok: true as const };
  }
  async beginPersistence(p: Parameters<PersistencePort['beginPersistence']>[0]) {
    const d = this.docs.get(p.generationId);
    if (!d) return { ok: false as const, reason: 'not_found' as const };
    d.persistenceStatus = 'PERSISTING';
    d.expectedScheduleCount = p.expectedScheduleCount;
    d.resultHash = p.resultHash;
    d.integrityVersion = 1;
    return { ok: true as const };
  }
  async insertSchedules(rows: AttemptScopedScheduleRow[]) {
    if (rows.length === 0) return { ok: true as const, inserted: 0 };
    const gid = rows[0].generationId;
    const list = this.schedules.get(gid) ?? [];
    list.push(...rows);
    this.schedules.set(gid, list);
    return { ok: true as const, inserted: rows.length };
  }
  async readAttemptSchedules(gid: string, aid: string) {
    return (this.schedules.get(gid) ?? []).filter((r) => r.generationAttemptId === aid);
  }
  async discardAttemptSchedules(gid: string, aid: string) {
    const list = this.schedules.get(gid) ?? [];
    const kept = list.filter((r) => r.generationAttemptId !== aid);
    this.schedules.set(gid, kept);
    return list.length - kept.length;
  }
  async completeGeneration(p: Parameters<PersistencePort['completeGeneration']>[0]) {
    const d = this.docs.get(p.generationId);
    if (!d) return { ok: false as const, reason: 'not_found' as const };
    d.status = 'COMPLETED';
    d.persistenceStatus = 'COMPLETED';
    d.finishedAt = p.finishedAt;
    d.structuralIdentity = p.structuralIdentity ?? null;
    d.configFingerprint = p.configFingerprint ?? null;
    d.inputFingerprint = p.inputFingerprint ?? null;
    return { ok: true as const };
  }
  async failGeneration(p: Parameters<PersistencePort['failGeneration']>[0]) {
    const d = this.docs.get(p.generationId);
    if (!d) return { ok: false as const, reason: 'not_found' as const };
    d.status = 'FAILED';
    d.persistenceStatus = 'FAILED';
    d.failureReport = p.failureReport;
    d.finishedAt = p.finishedAt;
    return { ok: true as const };
  }
  async renewLease() {
    return { ok: true as const };
  }
  async recoverExpiredLeases() {
    return [];
  }
  async abandonAttempt(p: Parameters<PersistencePort['abandonAttempt']>[0]) {
    const d = this.docs.get(p.generationId);
    if (!d) return { ok: false as const, reason: 'not_found' as const };
    d.status = 'PENDING';
    d.persistenceStatus = 'ABANDONED';
    d.generationAttemptId = null;
    return { ok: true as const };
  }
  async getGeneration(gid: string) {
    return this.docs.get(gid) ?? null;
  }
}

async function main() {
  log('=== PHASE 29 — PRODUCTION NOVELTY INTEGRATION TEST SUITE ===');

  // -------------------------------------------------------------------------
  // 1. Structural identity & fingerprints
  // -------------------------------------------------------------------------
  const synthBase = Array.from({ length: 20 }, (_, i) => mkSyntheticRow(i));
  const idBase = computeStructuralIdentityV1(synthBase);
  assert(idBase.identity.length === 64 && idBase.rowCount === 20, '1.1 structural identity valid');
  assert(
    computeStructuralIdentityV1(synthBase.map((r) => ({ ...r, roomId: 'r99', staffIds: ['s99'] }))).identity ===
      idBase.identity,
    '1.2 room & lecturer changes do not alter structural identity',
  );
  assert(
    computeStructuralIdentityV1([...synthBase].reverse()).identity === idBase.identity,
    '1.3 row order does not alter structural identity',
  );
  let threwEmpty = false;
  try {
    computeStructuralIdentityV1([]);
  } catch {
    threwEmpty = true;
  }
  assert(threwEmpty, '1.4 computeStructuralIdentityV1 throws on empty array');

  const input = buildRealisticSolverInput();
  const cfgFp1 = computeConfigFingerprintV1({
    academicYear: 2026,
    examTypeId: 'exam-midterm',
    termId: 'term-midterm-2026',
    semesters: [{ semesterId: 'sem-1', semesterNo: 1, sectionIds: ['sec-B', 'sec-A'] }],
    theatreCapacity: 2,
  });
  const cfgFp2 = computeConfigFingerprintV1({
    academicYear: 2026,
    examTypeId: 'exam-midterm',
    termId: 'term-midterm-2026',
    semesters: [{ semesterId: 'sem-1', semesterNo: 1, sectionIds: ['sec-A', 'sec-B'] }],
    theatreCapacity: 2,
  });
  const cfgFpDiff = computeConfigFingerprintV1({
    academicYear: 2027,
    examTypeId: 'exam-midterm',
    termId: 'term-midterm-2026',
    semesters: [{ semesterId: 'sem-1', semesterNo: 1, sectionIds: ['sec-A', 'sec-B'] }],
    theatreCapacity: 2,
  });
  assert(cfgFp1 === cfgFp2 && cfgFp1 !== cfgFpDiff, '1.5 configFingerprint canonical & sensitive');

  const inpFp1 = computeInputFingerprintV1(input, 2);
  const inpFp2 = computeInputFingerprintV1(input, 2);
  const inpFpDiff = computeInputFingerprintV1(input, 3);
  assert(inpFp1 === inpFp2 && inpFp1 !== inpFpDiff, '1.6 inputFingerprint canonical & sensitive');

  // -------------------------------------------------------------------------
  // 2. Complete history retrieval (dedup-before-limit + legacy compatibility)
  // -------------------------------------------------------------------------
  const shiftAll = synthBase.map((r) => ({ ...r, dayOfWeek: (r.dayOfWeek % 5) + 1 }));
  const shiftTwo = synthBase.map((r) => ({ ...r, dayOfWeek: ((r.dayOfWeek + 1) % 5) + 1 }));
  const legacySig = computeLegacyUniverseSignatureV1(synthBase);

  const histT0 = performance.now();
  const snap = buildComparableHistorySnapshot({
    rawEntries: [
      // 4 duplicates of synthBase first (would have hidden distinct schedules under limit(3)!)
      { generationId: 'g1', status: 'PUBLISHED', finishedAt: '2026-01-01T00:00:00Z', rows: synthBase, configFingerprint: cfgFp1, inputFingerprint: inpFp1, termId: 't1' },
      { generationId: 'g2', status: 'COMPLETED', finishedAt: '2026-01-02T00:00:00Z', rows: synthBase, configFingerprint: cfgFp1, inputFingerprint: inpFp1, termId: 't1' },
      { generationId: 'g3', status: 'COMPLETED', finishedAt: '2026-01-03T00:00:00Z', rows: synthBase, configFingerprint: cfgFp1, inputFingerprint: inpFp1, termId: 't1' },
      { generationId: 'g4', status: 'COMPLETED', finishedAt: '2026-01-04T00:00:00Z', rows: synthBase, configFingerprint: cfgFp1, inputFingerprint: inpFp1, termId: 't1' },
      // Distinct fingerprinted schedule beyond index 3
      { generationId: 'g5', status: 'COMPLETED', finishedAt: '2026-01-05T00:00:00Z', rows: shiftAll, configFingerprint: cfgFp1, inputFingerprint: inpFp1, termId: 't1' },
      // Legacy schedule without stored fingerprints (must be matched via legacy universe!)
      { generationId: 'g6-legacy', status: 'COMPLETED', finishedAt: '2026-01-06T00:00:00Z', rows: shiftTwo, configFingerprint: null, inputFingerprint: null, termId: 't1' },
      // Incompatible config (must be excluded)
      { generationId: 'g7-other', status: 'COMPLETED', finishedAt: '2026-01-07T00:00:00Z', rows: shiftAll, configFingerprint: cfgFpDiff, inputFingerprint: inpFp1, termId: 't1' },
    ],
    configFingerprint: cfgFp1,
    inputFingerprint: inpFp1,
    termId: 't1',
    expectedLegacyUniverse: legacySig,
  });
  const histDurationMs = Number((performance.now() - histT0).toFixed(2));
  assert(snap.entryCount === 3, '2.1 dedup-before-limit preserves all 3 distinct schedules', `entries=${snap.entryCount}`);
  assert(snap.deduplicatedCount === 3, '2.2 deduplicated 3 duplicate copies', `dedup=${snap.deduplicatedCount}`);
  assert(snap.legacyMatchedCount === 1, '2.3 legacy generation matched safely without mutation');

  // -------------------------------------------------------------------------
  // 3. Fail-closed gate boundary & malformed tests
  // -------------------------------------------------------------------------
  assert(!evaluateNoveltyGate([], snap, { integrityResult: OK_INTEGRITY }).acceptable, '3.1 empty candidate rejected');
  assert(!evaluateNoveltyGate(null, snap, { integrityResult: OK_INTEGRITY }).acceptable, '3.2 null candidate rejected');
  const below20 = synthBase.map((r, i) => (i < 3 ? { ...r, dayOfWeek: (r.dayOfWeek % 5) + 1 } : r)); // 15%
  const exact20 = synthBase.map((r, i) => (i < 4 ? { ...r, dayOfWeek: (r.dayOfWeek % 5) + 1 } : r)); // 20%
  const snapOne = buildComparableHistorySnapshot({
    rawEntries: [{ generationId: 'g1', status: 'PUBLISHED', finishedAt: '2026-01-01T00:00:00Z', rows: synthBase, configFingerprint: cfgFp1, inputFingerprint: inpFp1 }],
    configFingerprint: cfgFp1,
    inputFingerprint: inpFp1,
  });
  assert(
    evaluateNoveltyGate(below20, snapOne, { integrityResult: OK_INTEGRITY }).reason === 'below_minimum_distance',
    '3.3 15% rejected as below_minimum_distance',
  );
  assert(
    evaluateNoveltyGate(exact20, snapOne, { integrityResult: OK_INTEGRITY }).acceptable,
    '3.4 exact 20% accepted',
  );

  // -------------------------------------------------------------------------
  // 4. History-aware 16-attempt solver: sequential growing history + reproducibility + exhaustion
  // -------------------------------------------------------------------------
  const integrityCtx = buildScheduleIntegrityContext(input);
  const seqSchedules: PlacedSchedule[][] = [];
  const seqIds = new Set<string>();
  const seqRuntimes: number[] = [];
  const seqAttempts: number[] = [];
  const seqNodes: number[] = [];
  const seqSeeds = [101, 202, 303, 404, 505, 606];

  for (let sIdx = 0; sIdx < seqSeeds.length; sIdx++) {
    const t0 = performance.now();
    const res = solveTimetable(input, {
      theatreCapacity: 2,
      randomSeed: seqSeeds[sIdx],
      enforceNovelty: true,
      noveltyThresholdPercent: PRODUCTION_NOVELTY_THRESHOLD_PERCENT,
      noveltyMaxAttempts: 16,
      randomizedAttemptMaxNodes: 1_000,
      noveltyHistory: seqSchedules,
    });
    const elapsed = Number((performance.now() - t0).toFixed(2));
    seqRuntimes.push(elapsed);
    assert(res.ok, `4.${sIdx + 1} sequential gen #${sIdx + 1} (seed=${seqSeeds[sIdx]}) succeeded in ${elapsed}ms`);
    if (res.ok) {
      const integ = validateScheduleIntegrity(res.schedules, integrityCtx);
      assert(integ.ok, `4.${sIdx + 1}b sequential gen #${sIdx + 1} passes official hard validation`);
      const id = computeStructuralIdentityV1(res.schedules).identity;
      assert(!seqIds.has(id), `4.${sIdx + 1}c sequential gen #${sIdx + 1} has unique structural identity`);
      for (let prev = 0; prev < seqSchedules.length; prev++) {
        const d = compareSchedules(res.schedules, seqSchedules[prev]);
        assert(
          d.structuralChangedPercent >= 20,
          `4.${sIdx + 1}d distance vs gen #${prev + 1} >= 20%`,
          `${d.structuralChangedPercent}%`,
        );
      }
      seqIds.add(id);
      seqSchedules.push(res.schedules);
      seqAttempts.push(res.diagnostics.totalSolveAttempts);
      seqNodes.push(res.diagnostics.totalNodes);
    }
  }

  // Reproducibility: same seed + same input + same history -> identical normalized schedule
  const repro1 = solveTimetable(input, {
    theatreCapacity: 2,
    randomSeed: 77777,
    enforceNovelty: true,
    noveltyThresholdPercent: 20,
    noveltyMaxAttempts: 16,
    noveltyHistory: [seqSchedules[0]],
  });
  const repro2 = solveTimetable(input, {
    theatreCapacity: 2,
    randomSeed: 77777,
    enforceNovelty: true,
    noveltyThresholdPercent: 20,
    noveltyMaxAttempts: 16,
    noveltyHistory: [seqSchedules[0]],
  });
  assert(
    repro1.ok &&
      repro2.ok &&
      computeStructuralIdentityV1(repro1.schedules).identity ===
        computeStructuralIdentityV1(repro2.schedules).identity,
    '4.7 deterministic reproducibility (same seed + input + history -> identical identity)',
  );

  // Exhaustion test: force impossible threshold (101%) so all 16 attempts + fallback fail explicitly
  const exhausted = solveTimetable(input, {
    theatreCapacity: 2,
    randomSeed: 88888,
    enforceNovelty: true,
    noveltyThresholdPercent: 101,
    noveltyMaxAttempts: 4,
    noveltyHistory: [seqSchedules[0]],
  });
  assert(
    !exhausted.ok && exhausted.failureReport.startsWith('novelty_unavailable:'),
    '4.8 novelty exhaustion fails explicitly with novelty_unavailable (no silent duplicate fallback)',
    exhausted.ok ? 'unexpected ok' : exhausted.failureReport.slice(0, 50),
  );

  // -------------------------------------------------------------------------
  // 5. Concurrency-Safe Uniqueness Tests (2, 5, and 10 concurrent requests!)
  // -------------------------------------------------------------------------
  const concurrencyReport: Record<string, unknown> = {};

  // 5A: 2 concurrent identical candidates -> exactly 1 succeeds, 1 rejected
  {
    const store = new InMemoryNoveltyReservationStore();
    const emptySnap = buildComparableHistorySnapshot({ rawEntries: [], configFingerprint: cfgFp1, inputFingerprint: inpFp1 });
    const [r1, r2] = await Promise.all([
      store.acquireAndReserve({ configFingerprint: cfgFp1, inputFingerprint: inpFp1, generationId: 'c2-a', attemptId: 'a1', candidateRows: synthBase, integrityResult: OK_INTEGRITY, committedHistory: emptySnap }),
      store.acquireAndReserve({ configFingerprint: cfgFp1, inputFingerprint: inpFp1, generationId: 'c2-b', attemptId: 'a2', candidateRows: synthBase, integrityResult: OK_INTEGRITY, committedHistory: emptySnap }),
    ]);
    const okCount = [r1, r2].filter((r) => r.ok).length;
    assert(okCount === 1, '5.1 2-concurrent identical candidates: exactly 1 reserved, 1 rejected');
    concurrencyReport.twoConcurrentIdentical = { okCount, rejectedCount: 2 - okCount };
  }

  // 5B: 2 concurrent DIFFERENT identities only 5% apart (< 20%) -> exactly 1 succeeds!
  {
    const store = new InMemoryNoveltyReservationStore();
    const emptySnap = buildComparableHistorySnapshot({ rawEntries: [], configFingerprint: cfgFp1, inputFingerprint: inpFp1 });
    const nearRows = synthBase.map((r, i) => (i === 0 ? { ...r, dayOfWeek: (r.dayOfWeek % 5) + 1 } : r)); // 5% diff
    const [r1, r2] = await Promise.all([
      store.acquireAndReserve({ configFingerprint: cfgFp1, inputFingerprint: inpFp1, generationId: 'c2n-a', attemptId: 'a1', candidateRows: synthBase, integrityResult: OK_INTEGRITY, committedHistory: emptySnap }),
      store.acquireAndReserve({ configFingerprint: cfgFp1, inputFingerprint: inpFp1, generationId: 'c2n-b', attemptId: 'a2', candidateRows: nearRows, integrityResult: OK_INTEGRITY, committedHistory: emptySnap }),
    ]);
    const okCount = [r1, r2].filter((r) => r.ok).length;
    const rejected = [r1, r2].find((r) => !r.ok);
    assert(
      okCount === 1 && rejected?.reason === 'gate_rejected' && rejected.gateResult?.reason === 'below_minimum_distance',
      '5.2 2-concurrent <20% different identities: serialized lock rejects 2nd as below_minimum_distance',
    );
    concurrencyReport.twoConcurrentNearDuplicate5Pct = { okCount, rejectedReason: rejected && !rejected.ok ? rejected.gateResult?.reason : null };
  }

  // Helper for N-concurrent stress test (5 and 10 concurrent requests)
  async function runNConcurrent(n: number) {
    const store = new InMemoryNoveltyReservationStore();
    const emptySnap = buildComparableHistorySnapshot({ rawEntries: [], configFingerprint: cfgFp1, inputFingerprint: inpFp1 });
    // Build a mix of candidates: some distinct >=20%, some duplicates, some <20% apart
    const candidates: ComparablePlacement[][] = [];
    for (let i = 0; i < n; i++) {
      if (i % 3 === 0) {
        // Distinct full day/period shifts
        candidates.push(
          synthBase.map((r) => ({
            ...r,
            dayOfWeek: ((r.dayOfWeek + i) % 5) + 1,
            startPeriodNo: ((r.startPeriodNo + i) % 6) + 1,
            endPeriodNo: ((r.startPeriodNo + i) % 6) + 1,
          })),
        );
      } else if (i % 3 === 1) {
        // Exact duplicate of candidate 0
        candidates.push([...candidates[0]]);
      } else {
        // Near-duplicate (5% diff from candidate 0)
        candidates.push(
          candidates[0].map((r, idx) => (idx === 0 ? { ...r, dayOfWeek: (r.dayOfWeek % 5) + 1 } : r)),
        );
      }
    }

    const results = await Promise.all(
      candidates.map(async (rows, i) => {
        const res = await store.acquireAndReserve({
          configFingerprint: cfgFp1,
          inputFingerprint: inpFp1,
          generationId: `c${n}-${i}`,
          attemptId: `att-${i}`,
          candidateRows: rows,
          integrityResult: OK_INTEGRITY,
          committedHistory: emptySnap,
        });
        if (res.ok) {
          const committed = await store.commitReservation({
            reservationId: res.reservationId,
            generationId: `c${n}-${i}`,
            attemptId: `att-${i}`,
          });
          return { i, ok: committed.ok, rows, identity: res.structuralIdentity, waitMs: res.waitMs };
        }
        return { i, ok: false, rows, identity: null, waitMs: res.waitMs, reason: res.gateResult?.reason ?? res.reason };
      }),
    );

    const committed = results.filter((r) => r.ok);
    const uniqueCommittedIds = new Set(committed.map((c) => c.identity));
    let minPairwiseDist = 100;
    for (let a = 0; a < committed.length; a++) {
      for (let b = a + 1; b < committed.length; b++) {
        const d = compareSchedules(committed[a].rows, committed[b].rows).structuralChangedPercent;
        if (d < minPairwiseDist) minPairwiseDist = d;
      }
    }
    const maxWaitMs = Math.max(...results.map((r) => r.waitMs));
    return {
      total: n,
      committedCount: committed.length,
      rejectedCount: n - committed.length,
      allUniqueIdentities: uniqueCommittedIds.size === committed.length,
      minPairwiseDist,
      maxWaitMs,
    };
  }

  const c5 = await runNConcurrent(5);
  assert(
    c5.committedCount >= 2 && c5.allUniqueIdentities && c5.minPairwiseDist >= 20,
    '5.3 5-concurrent requests: zero duplicate or <20% commits',
    JSON.stringify(c5),
  );
  concurrencyReport.fiveConcurrent = c5;

  const c10 = await runNConcurrent(10);
  assert(
    c10.committedCount >= 3 && c10.allUniqueIdentities && c10.minPairwiseDist >= 20,
    '5.4 10-concurrent requests: zero duplicate or <20% commits',
    JSON.stringify(c10),
  );
  concurrencyReport.tenConcurrent = c10;

  // 5C: Reservation expiry, recovery, wrong-owner commit fence, and release
  {
    const store = new InMemoryNoveltyReservationStore();
    const emptySnap = buildComparableHistorySnapshot({ rawEntries: [], configFingerprint: cfgFp1, inputFingerprint: inpFp1 });
    const r = await store.acquireAndReserve({
      configFingerprint: cfgFp1,
      inputFingerprint: inpFp1,
      generationId: 'exp-1',
      attemptId: 'att-1',
      candidateRows: synthBase,
      integrityResult: OK_INTEGRITY,
      committedHistory: emptySnap,
    });
    assert(r.ok, '5.5 initial reservation succeeds');
    if (r.ok) {
      // Wrong attemptId cannot commit
      const wrongOwner = await store.commitReservation({
        reservationId: r.reservationId,
        generationId: 'exp-1',
        attemptId: 'att-WRONG',
      });
      assert(!wrongOwner.ok && wrongOwner.reason === 'reservation_conflict', '5.6 wrong owner blocked at commit');

      // Backdate lease -> expired reservation cannot commit, recovery frees it
      store.setLeaseForTest(r.reservationId, new Date(Date.now() - 5_000));
      const expiredCommit = await store.commitReservation({
        reservationId: r.reservationId,
        generationId: 'exp-1',
        attemptId: 'att-1',
      });
      assert(!expiredCommit.ok && expiredCommit.reason === 'reservation_conflict', '5.7 expired reservation blocked at commit');

      const recovered = await store.recoverExpiredReservations(new Date());
      assert(recovered === 1, '5.8 recoverExpiredReservations expires stale lease');

      // New request can now reserve the same schedule after expiry
      const afterRecovery = await store.acquireAndReserve({
        configFingerprint: cfgFp1,
        inputFingerprint: inpFp1,
        generationId: 'exp-2',
        attemptId: 'att-2',
        candidateRows: synthBase,
        integrityResult: OK_INTEGRITY,
        committedHistory: emptySnap,
      });
      assert(afterRecovery.ok, '5.9 subsequent generation succeeds after expired reservation recovery');
    }
  }

  // -------------------------------------------------------------------------
  // 6. GenerationWorker End-to-End Integration Tests
  // -------------------------------------------------------------------------
  {
    const port = new FakeWorkerPort([
      { _id: 'w-gen-1', termId: 't1', generatedByStaffId: 's1', generatedByRole: 'admin', status: 'PENDING', randomSeed: 11111, generationAttemptId: null, leaseExpiresAt: null },
      { _id: 'w-gen-2', termId: 't1', generatedByStaffId: 's1', generatedByRole: 'admin', status: 'PENDING', randomSeed: 22222, generationAttemptId: null, leaseExpiresAt: null },
      { _id: 'w-gen-err', termId: 't1', generatedByStaffId: 's1', generatedByRole: 'admin', status: 'PENDING', randomSeed: 33333, generationAttemptId: null, leaseExpiresAt: null },
    ]);
    const resStore = new InMemoryNoveltyReservationStore();
    const committedRows: Array<{ generationId: string; rows: ComparablePlacement[]; configFp: string; inputFp: string }> = [];

    const worker = new GenerationWorker(
      port,
      { run: async (inp, cfg) => solveTimetable(inp, cfg) },
      {
        enforceNovelty: true,
        noveltyThresholdPercent: 20,
        noveltyMaxAttempts: 16,
        resolveConfigMeta: async () => ({ academicYear: 2026, examTypeId: 'exam-midterm' }),
        loadComparableHistory: async ({ configFingerprint, inputFingerprint }) =>
          buildComparableHistorySnapshot({
            rawEntries: committedRows.map((c) => ({
              generationId: c.generationId,
              status: 'COMPLETED',
              finishedAt: new Date().toISOString(),
              rows: c.rows,
              configFingerprint: c.configFp,
              inputFingerprint: c.inputFp,
            })),
            configFingerprint,
            inputFingerprint,
          }),
        noveltyReservationStore: resStore,
      },
    );

    const w1 = await worker.runGeneration({
      generationId: 'w-gen-1',
      termId: 't1',
      scope: input.scope,
      loadSolverInput: async () => buildRealisticSolverInput('w-gen-1'),
    });
    assert(w1.ok, '6.1 worker gen #1 succeeds with novelty enforcement');
    const doc1 = await port.getGeneration('w-gen-1');
    assert(
      Boolean(doc1?.structuralIdentity && doc1?.configFingerprint && doc1?.inputFingerprint),
      '6.2 worker gen #1 persisted structuralIdentity & fingerprints',
    );
    if (w1.ok && doc1?.configFingerprint && doc1?.inputFingerprint) {
      committedRows.push({
        generationId: 'w-gen-1',
        rows: await port.readAttemptSchedules('w-gen-1', w1.attemptId),
        configFp: doc1.configFingerprint,
        inputFp: doc1.inputFingerprint,
      });
    }

    const w2 = await worker.runGeneration({
      generationId: 'w-gen-2',
      termId: 't1',
      scope: input.scope,
      loadSolverInput: async () => buildRealisticSolverInput('w-gen-2'),
    });
    assert(w2.ok, '6.3 worker gen #2 succeeds with novel schedule vs gen #1');
    const doc2 = await port.getGeneration('w-gen-2');
    assert(
      doc2?.structuralIdentity !== doc1?.structuralIdentity,
      '6.4 worker gen #2 has distinct structural identity from gen #1',
    );
    if (w1.ok && w2.ok) {
      const r1 = await port.readAttemptSchedules('w-gen-1', w1.attemptId);
      const r2 = await port.readAttemptSchedules('w-gen-2', w2.attemptId);
      const dist = compareSchedules(r1, r2).structuralChangedPercent;
      assert(dist >= 20, '6.5 worker gen #2 is >=20% structurally distant from gen #1', `${dist}%`);
    }

    // Fail-closed history_unavailable test
    const brokenHistoryWorker = new GenerationWorker(
      port,
      { run: async (inp, cfg) => solveTimetable(inp, cfg) },
      {
        enforceNovelty: true,
        loadComparableHistory: async () => {
          throw new Error('simulated history read timeout');
        },
      },
    );
    const wErr = await brokenHistoryWorker.runGeneration({
      generationId: 'w-gen-err',
      termId: 't1',
      scope: input.scope,
      loadSolverInput: async () => buildRealisticSolverInput('w-gen-err'),
    });
    assert(
      !wErr.ok && wErr.reason.startsWith('history_unavailable:'),
      '6.6 worker fails closed with history_unavailable when history loader fails',
      wErr.ok ? 'unexpected ok' : wErr.reason,
    );
  }

  const perfSummary = {
    sequentialCount: seqRuntimes.length,
    medianRuntimeMs: percentile(seqRuntimes, 50),
    p95RuntimeMs: percentile(seqRuntimes, 95),
    maxRuntimeMs: Math.max(...seqRuntimes),
    medianAttempts: percentile(seqAttempts, 50),
    maxAttempts: Math.max(...seqAttempts),
    medianNodes: percentile(seqNodes, 50),
    maxNodes: Math.max(...seqNodes),
    historyRetrievalMs: histDurationMs,
  };

  log(`\nPerformance Summary: ${JSON.stringify(perfSummary)}`);
  log(`Phase 29 Summary: ${passed} passed, ${failed} failed`);

  writeFileSync(
    'scripts/_phase29_results.json',
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        passed,
        failed,
        verdict: failed === 0 ? 'PASS' : 'FAIL',
        performance: perfSummary,
        concurrency: concurrencyReport,
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync('scripts/_phase29_run.log', logs.join('\n') + '\n', 'utf8');

  if (failed > 0) process.exit(1);
}

void main();
