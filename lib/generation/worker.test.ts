// lib/generation/worker.test.ts
//
// Pure, database-free tests for lib/generation/worker.ts.
//
// The fake PersistencePort implements the same fencing contract as the Mongo
// repository: a write is only accepted while the generation is GENERATING, the
// attempt id matches, and (for persistence) the lease is live. No MongoDB or
// PostgreSQL connection is opened and no route is imported.
//
// Run with:
//   node --experimental-strip-types lib/generation/worker.test.ts

import {
  GenerationWorker,
  effectiveGenerationTimeoutMs,
  HARD_MAX_GENERATION_TIME_MS,
  MAX_CONSECUTIVE_LEASE_RENEWAL_FAILURES,
  type AttemptScopedScheduleRow,
  type GenerationDoc,
  type LeaseRecoveryResult,
  type PersistencePort,
  type SolverRunner,
} from './worker.ts';
import type {
  CourseRef,
  SectionRef,
  SemesterRef,
  PlacedSchedule,
  SolverConfig,
  SolverInput,
  SolverResult,
  StaffRef,
  TeachingAssignmentRef,
  TimeSlotRef,
} from '../timetable/solver.ts';
import type { GenerationStatus } from '../../components/shared/api.ts';

// ---------------------------------------------------------------------------
// Mini test runner
// ---------------------------------------------------------------------------

let passes = 0;
let failures = 0;

function assert(cond: boolean, msg: string): void {
  if (cond) {
    passes++;
  } else {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
}

function assertEqual(actual: unknown, expected: unknown, msg: string): void {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${msg} (actual=${JSON.stringify(actual)}, expected=${JSON.stringify(expected)})`,
  );
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const course: CourseRef = {
  _id: 'course-CS-101',
  courseCode: 'CS-101',
  courseName: 'Intro',
  semesterId: 'semester-1',
  semesterNo: 1,
  unitId: 'unit-1',
  unitName: 'CS',
  isRequired: true,
};

const staff: StaffRef = {
  _id: 'staff-1',
  staffName: 'Daw Test',
  unitId: 'unit-1',
  unitName: 'CS',
};

const section: SectionRef = { _id: 'section-A', sectionName: 'A' };
const semester: SemesterRef = { _id: 'semester-1', semesterNo: 1 };
const slot: TimeSlotRef = {
  _id: 'slot-1',
  periodNo: 1,
  startTime: '09:00',
  endTime: '09:50',
  displayOrder: 1,
};

const assignment: TeachingAssignmentRef = {
  _id: 'ta-1',
  courseId: course._id,
  course,
  staffId: staff._id,
  staff,
  sectionId: section._id,
  section,
  assignmentStatus: 'ACTIVE',
};

const sectionB: SectionRef = { _id: 'section-B', sectionName: 'B' };
const courseB: CourseRef = {
  ...course,
  _id: 'course-CS-102',
  courseCode: 'CS-102',
  courseName: 'Data Structures',
};
const assignmentB: TeachingAssignmentRef = {
  ...assignment,
  _id: 'ta-2',
  courseId: courseB._id,
  course: courseB,
  sectionId: sectionB._id,
  section: sectionB,
};

function solverInput(overrides: Partial<SolverInput> = {}): SolverInput {
  return {
    generationId: 'g1',
    scope: null,
    assignments: [assignment],
    groupMembersByGroup: new Map(),
    requirementsByCourse: new Map([
      [
        course._id,
        [
          {
            _id: 'cmr-1',
            courseId: course._id,
            meetingType: 'LECTURE',
            sessionsPerWeek: 1,
            periodsPerSession: 1,
          },
        ],
      ],
    ]),
    timeSlots: [slot],
    semesters: new Map([[semester._id, semester]]),
    sections: new Map([[section._id, section]]),
    ...overrides,
  };
}

function schedule(index = 0): SolverResult {
  return {
    ok: true,
    schedules: [
      {
        generationId: 'g1',
        teachingAssignmentId: assignment._id,
        teachingGroupId: null,
        dayOfWeek: 1,
        startSlotId: 'slot-1',
        endSlotId: 'slot-1',
        startPeriodNo: 1,
        endPeriodNo: 1,
        scheduleStatus: 'PENDING',
        scheduleType: 'COURSE',
        meetingType: 'LECTURE',
        courseCode: course.courseCode,
        courseName: course.courseName,
        staffName: staff.staffName,
        staffIds: [staff._id],
        sectionName: section.sectionName,
        sectionIds: [section._id],
        semesterId: semester._id,
        semesterNo: semester.semesterNo,
      },
    ],
    diagnostics: {
      electiveCombos: 0,
      totalSolveAttempts: 1,
      totalNodes: 1,
      forwardCheckPrunes: 0,
      cacheHits: 0,
      cacheMisses: 0,
      mrvCalls: 1,
      canPlaceCalls: 1,
      maxDepth: 1,
      placements: 1 + index,
      backtracks: 0,
    },
  };
}

function failedResult(report = 'no valid timetable'): SolverResult {
  return { ok: false, failureReport: report, diagnostics: schedule().diagnostics };
}

/** Input with two required courses in two sections, both taught by the same lecturer. */
function multiInput(): SolverInput {
  return solverInput({
    assignments: [assignment, assignmentB],
    requirementsByCourse: new Map([
      [
        course._id,
        [
          {
            _id: 'cmr-1',
            courseId: course._id,
            meetingType: 'LECTURE',
            sessionsPerWeek: 1,
            periodsPerSession: 1,
          },
        ],
      ],
      [
        courseB._id,
        [
          {
            _id: 'cmr-2',
            courseId: courseB._id,
            meetingType: 'LECTURE',
            sessionsPerWeek: 1,
            periodsPerSession: 1,
          },
        ],
      ],
    ]),
    sections: new Map([
      [section._id, section],
      [sectionB._id, sectionB],
    ]),
    scope: new Map([[semester._id, new Set([section._id, sectionB._id])]]),
  });
}

type SolvingSchedules = Extract<SolverResult, { ok: true }>;

function okBase(): SolvingSchedules {
  const base = schedule();
  if (!base.ok) {
    throw new Error('schedule() fixture must produce an ok result');
  }
  return base;
}

function secondScheduleRow(): PlacedSchedule {
  const first = okBase().schedules[0];
  return {
    ...first,
    teachingAssignmentId: assignmentB._id,
    courseCode: courseB.courseCode,
    courseName: courseB.courseName,
    sectionName: sectionB.sectionName,
    sectionIds: [sectionB._id],
    dayOfWeek: 2,
    startSlotId: 'slot-1',
    endSlotId: 'slot-1',
    startPeriodNo: 1,
    endPeriodNo: 1,
  };
}

/** Two legal rows: same lecturer, different days. */
function twoValidSchedules(): SolvingSchedules {
  const base = okBase();
  return {
    ok: true,
    diagnostics: base.diagnostics,
    schedules: [base.schedules[0], secondScheduleRow()],
  };
}

/** Two rows that the solver must never emit: same lecturer, same day/period. */
function conflictingSchedules(): SolvingSchedules {
  const base = twoValidSchedules();
  return {
    ok: true,
    diagnostics: base.diagnostics,
    schedules: [
      base.schedules[0],
      { ...base.schedules[1], dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 1 },
    ],
  };
}

function attemptRows(attemptId: string): AttemptScopedScheduleRow[] {
  return twoValidSchedules().schedules.map((s, index) => ({
    _id: `g1:${attemptId}:${String(index).padStart(5, '0')}`,
    generationId: 'g1',
    generationAttemptId: attemptId,
    termId: 'term-1',
    teachingAssignmentId: s.teachingAssignmentId,
    teachingGroupId: s.teachingGroupId,
    dayOfWeek: s.dayOfWeek,
    startSlotId: s.startSlotId,
    endSlotId: s.endSlotId,
    startPeriodNo: s.startPeriodNo,
    endPeriodNo: s.endPeriodNo,
    scheduleStatus: s.scheduleStatus,
    scheduleType: s.scheduleType,
    meetingType: s.meetingType,
    courseCode: s.courseCode,
    courseName: s.courseName,
    staffName: s.staffName,
    staffIds: s.staffIds,
    sectionName: s.sectionName,
    sectionIds: s.sectionIds,
    semesterId: s.semesterId,
    semesterNo: s.semesterNo,
    createdAt: new Date(0),
  }));
}

function generationDoc(overrides: Partial<GenerationDoc> = {}): GenerationDoc {
  return {
    _id: 'g1',
    termId: 'term-1',
    generatedByStaffId: 'staff-1',
    generatedByRole: 'hod',
    status: 'PENDING',
    generationAttemptId: null,
    leaseExpiresAt: null,
    createdAt: new Date(0),
    ...overrides,
  };
}

class FakeSolver implements SolverRunner {
  calls = 0;
  constructor(private readonly impl: (input: SolverInput, config: SolverConfig) => Promise<SolverResult>) {}
  async run(input: SolverInput, config: SolverConfig): Promise<SolverResult> {
    this.calls++;
    return this.impl(input, config);
  }
}

// ---------------------------------------------------------------------------
// In-memory fencing persistence port
// ---------------------------------------------------------------------------

class FakePersistence implements PersistencePort {
  readonly docs = new Map<string, GenerationDoc>();
  readonly schedules = new Map<string, AttemptScopedScheduleRow[]>();
  readonly events: { generationId: string; type: string; payload: unknown }[] = [];
  renewShouldFail = false;
  /** Simulates a transport error while renewing the lease. */
  renewShouldThrow = false;
  insertShouldFail = false;
  renewCalls = 0;
  failCalls = 0;
  beginCalls = 0;
  completeCalls = 0;
  /**
   * Test hook: mutate the stored staging rows immediately after they are
   * accepted. Simulates a persistence-side transformation that happens after
   * the pre-persist integrity gate.
   */
  mutateStoredRowsAfterInsert?: (rows: AttemptScopedScheduleRow[]) => void;
  /**
   * Test hook: mutate the stored staging rows inside completeGeneration,
   * after the worker's pre-promotion read but before the repository's own
   * validateRows fence. Simulates a race during promotion.
   */
  mutateStoredRowsBeforeComplete?: () => void;
  private now = () => new Date();

  constructor(doc: GenerationDoc, now?: () => Date) {
    this.docs.set(doc._id, doc);
    if (now) this.now = now;
  }

  private isOwner(generationId: string, attemptId: string): boolean {
    const doc = this.docs.get(generationId);
    return (
      !!doc &&
      doc.status === 'GENERATING' &&
      doc.generationAttemptId === attemptId &&
      !!doc.leaseExpiresAt &&
      new Date(doc.leaseExpiresAt).getTime() > this.now().getTime()
    );
  }

  async claimGeneration(params: {
    generationId: string;
    expectedStatuses: GenerationStatus[];
    attemptId: string;
    leaseExpiresAt: Date;
  }): Promise<
    | { ok: true; doc: GenerationDoc }
    | { ok: false; reason: 'not_found' | 'not_claimable' | 'already_claimed' }
  > {
    const doc = this.docs.get(params.generationId);
    if (!doc) return { ok: false, reason: 'not_found' };
    if (!params.expectedStatuses.includes(doc.status)) {
      return { ok: false, reason: 'not_claimable' };
    }
    const updated: GenerationDoc = {
      ...doc,
      status: 'GENERATING',
      generationAttemptId: params.attemptId,
      leaseExpiresAt: params.leaseExpiresAt,
      startedAt: this.now(),
      persistenceStatus: 'CLAIMED',
      expectedScheduleCount: null,
      persistedScheduleCount: 0,
      resultHash: null,
      integrityVersion: null,
      failureReport: null,
    };
    this.docs.set(doc._id, updated);
    return { ok: true, doc: updated };
  }

  async markSolving(params: {
    generationId: string;
    attemptId: string;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }> {
    const doc = this.docs.get(params.generationId);
    if (!doc) return { ok: false, reason: 'not_found' };
    if (!this.isOwner(params.generationId, params.attemptId) || doc.persistenceStatus !== 'CLAIMED') {
      return { ok: false, reason: 'stale_worker' };
    }
    this.docs.set(doc._id, { ...doc, persistenceStatus: 'SOLVING' });
    return { ok: true };
  }

  async beginPersistence(params: {
    generationId: string;
    attemptId: string;
    expectedScheduleCount: number;
    resultHash: string;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' | 'invalid_state' }> {
    const doc = this.docs.get(params.generationId);
    if (!doc) return { ok: false, reason: 'not_found' };
    if (!this.isOwner(params.generationId, params.attemptId)) {
      return { ok: false, reason: 'stale_worker' };
    }
    if (doc.persistenceStatus !== 'CLAIMED' && doc.persistenceStatus !== 'SOLVING') {
      return { ok: false, reason: 'invalid_state' };
    }
    this.beginCalls++;
    this.docs.set(doc._id, {
      ...doc,
      persistenceStatus: 'PERSISTING',
      expectedScheduleCount: params.expectedScheduleCount,
      persistedScheduleCount: 0,
      resultHash: params.resultHash,
      integrityVersion: 1,
    });
    return { ok: true };
  }

  async insertSchedules(
    rows: AttemptScopedScheduleRow[],
  ): Promise<
    { ok: true; inserted: number } | { ok: false; reason: 'stale_worker' | 'not_found' }
  > {
    if (rows.length === 0) return { ok: true, inserted: 0 };
    const generationId = rows[0].generationId;
    const attemptId = rows[0].generationAttemptId;
    if (this.insertShouldFail) return { ok: false, reason: 'stale_worker' };
    const doc = this.docs.get(generationId);
    if (!doc) return { ok: false, reason: 'not_found' };
    if (
      !this.isOwner(generationId, attemptId) ||
      doc.persistenceStatus !== 'PERSISTING'
    ) {
      return { ok: false, reason: 'stale_worker' };
    }
    const list = this.schedules.get(generationId) ?? [];
    for (const row of rows) {
      if (!list.some((r) => r._id === row._id)) list.push(row);
    }
    this.schedules.set(generationId, list);
    this.docs.set(generationId, { ...doc, persistedScheduleCount: list.length });
    this.mutateStoredRowsAfterInsert?.(list);
    return { ok: true, inserted: rows.length };
  }

  async readAttemptSchedules(
    generationId: string,
    attemptId: string,
  ): Promise<AttemptScopedScheduleRow[]> {
    return (this.schedules.get(generationId) ?? []).filter(
      (row) => row.generationAttemptId === attemptId,
    );
  }

  async discardAttemptSchedules(
    generationId: string,
    attemptId: string,
  ): Promise<number> {
    const list = this.schedules.get(generationId) ?? [];
    const kept = list.filter((row) => row.generationAttemptId !== attemptId);
    const deleted = list.length - kept.length;
    this.schedules.set(generationId, kept);
    return deleted;
  }

  async completeGeneration(params: {
    generationId: string;
    attemptId: string;
    expectedScheduleCount: number;
    resultHash: string;
    finishedAt: Date;
    validateRows?: (rows: AttemptScopedScheduleRow[]) => string[];
  }): Promise<
    | { ok: true; idempotent?: boolean }
    | {
        ok: false;
        reason:
          | 'stale_worker'
          | 'not_found'
          | 'incomplete_persistence'
          | 'result_hash_mismatch'
          | 'invalid_state'
          | 'integrity_failed';
      }
  > {
    this.completeCalls++;
    const doc = this.docs.get(params.generationId);
    if (!doc) return { ok: false, reason: 'not_found' };
    if (doc.status === 'COMPLETED' && doc.generationAttemptId === params.attemptId) {
      return { ok: true, idempotent: true };
    }
    if (!this.isOwner(params.generationId, params.attemptId)) {
      return { ok: false, reason: 'stale_worker' };
    }
    if (doc.resultHash !== params.resultHash) return { ok: false, reason: 'result_hash_mismatch' };
    const count = (this.schedules.get(params.generationId) ?? []).filter(
      (r) => r.generationAttemptId === params.attemptId,
    ).length;
    if (count !== params.expectedScheduleCount) {
      return { ok: false, reason: 'incomplete_persistence' };
    }
    this.mutateStoredRowsBeforeComplete?.();
    if (params.validateRows) {
      const rows = await this.readAttemptSchedules(params.generationId, params.attemptId);
      if (params.validateRows(rows).length > 0) {
        return { ok: false, reason: 'integrity_failed' };
      }
    }
    this.docs.set(doc._id, {
      ...doc,
      status: 'COMPLETED',
      persistenceStatus: 'COMPLETED',
      persistedScheduleCount: count,
      finishedAt: params.finishedAt,
    });
    return { ok: true };
  }

  async failGeneration(params: {
    generationId: string;
    attemptId: string;
    failureReport: string;
    finishedAt: Date;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }> {
    this.failCalls++;
    const doc = this.docs.get(params.generationId);
    if (!doc) return { ok: false, reason: 'not_found' };
    if (!this.isOwner(params.generationId, params.attemptId)) {
      return { ok: false, reason: 'stale_worker' };
    }
    this.docs.set(doc._id, {
      ...doc,
      status: 'FAILED',
      persistenceStatus: 'FAILED',
      failureReport: params.failureReport,
      finishedAt: params.finishedAt,
    });
    return { ok: true };
  }

  async renewLease(params: {
    generationId: string;
    attemptId: string;
    leaseExpiresAt: Date;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }> {
    this.renewCalls++;
    if (this.renewShouldThrow) {
      throw new Error('lease transport failure');
    }
    const doc = this.docs.get(params.generationId);
    if (!doc) return { ok: false, reason: 'not_found' };
    if (this.renewShouldFail || !this.isOwner(params.generationId, params.attemptId)) {
      return { ok: false, reason: 'stale_worker' };
    }
    this.docs.set(doc._id, { ...doc, leaseExpiresAt: params.leaseExpiresAt });
    return { ok: true };
  }

  async recoverExpiredLeases(): Promise<LeaseRecoveryResult[]> {
    return [];
  }

  async abandonAttempt(params: {
    generationId: string;
    attemptId: string;
    reason: string;
    now: Date;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }> {
    const doc = this.docs.get(params.generationId);
    if (!doc) return { ok: false, reason: 'not_found' };
    if (!this.isOwner(params.generationId, params.attemptId)) {
      return { ok: false, reason: 'stale_worker' };
    }
    this.docs.set(doc._id, {
      ...doc,
      status: 'PENDING',
      persistenceStatus: 'ABANDONED',
      generationAttemptId: null,
      lastAbandonedAttemptId: params.attemptId,
      leaseExpiresAt: null,
      lastError: params.reason,
      abandonedAt: params.now,
    });
    return { ok: true };
  }

  async getGeneration(generationId: string): Promise<GenerationDoc | null> {
    return this.docs.get(generationId) ?? null;
  }

  countSchedules(generationId: string): number {
    return this.schedules.get(generationId)?.length ?? 0;
  }
}

// ---------------------------------------------------------------------------
// Timeout bounds
// ---------------------------------------------------------------------------

{
  assertEqual(effectiveGenerationTimeoutMs(1000), 1000, 'configured timeout honoured');
  assertEqual(
    effectiveGenerationTimeoutMs(0),
    120_000,
    'zero timeout falls back to the default (never infinite)',
  );
  assertEqual(
    effectiveGenerationTimeoutMs(Number.POSITIVE_INFINITY),
    120_000,
    'infinite timeout falls back to the default',
  );
  assertEqual(
    effectiveGenerationTimeoutMs(HARD_MAX_GENERATION_TIME_MS * 10),
    HARD_MAX_GENERATION_TIME_MS,
    'timeout is capped by the hard maximum',
  );
}

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

async function happyPath(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  const solver = new FakeSolver(async () => schedule());
  const worker = new GenerationWorker(persistence, solver, {
    leaseMs: 60_000,
    heartbeatMs: 60_000,
    persistenceBatchSize: 1,
  });

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => solverInput(),
  });

  assert(result.ok, 'happy path succeeds');
  if (!result.ok) return;
  assertEqual(result.scheduleCount, 1, 'one schedule persisted');
  const doc = persistence.docs.get('g1');
  assertEqual(doc?.status, 'COMPLETED', 'generation promoted to COMPLETED');
  assertEqual(doc?.persistenceStatus, 'COMPLETED', 'persistence state COMPLETED');
  assertEqual(doc?.expectedScheduleCount, 1, 'expected count recorded');
  assertEqual(doc?.persistedScheduleCount, 1, 'persisted count matches');
  const rows = persistence.schedules.get('g1') ?? [];
  assertEqual(rows.length, 1, 'one staging row exists');
  assertEqual(
    rows[0]._id,
    `g1:${result.attemptId}:00000`,
    'schedule id is deterministic per attempt/index',
  );
  assertEqual(rows[0].generationAttemptId, result.attemptId, 'row is attempt-scoped');
}

// ---------------------------------------------------------------------------
// Claim rejection
// ---------------------------------------------------------------------------

async function claimRejected(): Promise<void> {
  const persistence = new FakePersistence(
    generationDoc({ status: 'COMPLETED', generationAttemptId: 'old-attempt' }),
  );
  const solver = new FakeSolver(async () => schedule());
  const worker = new GenerationWorker(persistence, solver);

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => solverInput(),
  });
  assert(!result.ok, 'completed generation is not claimable');
  assert(
    !result.ok && result.reason === 'claim_failed:not_claimable',
    'claim rejection reason is explicit',
  );
  assertEqual(solver.calls, 0, 'solver never runs without a claim');
}

// ---------------------------------------------------------------------------
// Solver failure
// ---------------------------------------------------------------------------

async function solverFailure(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  const solver = new FakeSolver(async () => failedResult('conflict'));
  const worker = new GenerationWorker(persistence, solver);

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => solverInput(),
  });
  assert(!result.ok, 'solver failure is reported');
  assert(!result.ok && result.reason.includes('solve_failed'), 'failure reason is solve_failed');
  assertEqual(persistence.docs.get('g1')?.status, 'FAILED', 'generation marked FAILED');
  assertEqual(
    persistence.docs.get('g1')?.failureReport,
    'conflict',
    'solver report stored',
  );
  assertEqual(persistence.countSchedules('g1'), 0, 'no staging rows on failure');
}

// ---------------------------------------------------------------------------
// Pre-solver validation failure
// ---------------------------------------------------------------------------

async function validationFailure(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  const solver = new FakeSolver(async () => schedule());
  const worker = new GenerationWorker(persistence, solver);
  const broken: TeachingAssignmentRef = {
    ...assignment,
    course: { ...course, unitId: null },
  };

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => solverInput({ assignments: [broken] }),
  });
  assert(!result.ok, 'validation failure blocks generation');
  assert(
    !result.ok && result.reason.startsWith('validation_failed'),
    'validation failure reason',
  );
  assertEqual(solver.calls, 0, 'solver is not called after a blocking validation error');
  assertEqual(persistence.docs.get('g1')?.status, 'FAILED', 'generation marked FAILED');
  assert(
    persistence.docs.get('g1')?.failureReport?.includes('unitId') ?? false,
    'failure report explains the ownership error',
  );
}

// ---------------------------------------------------------------------------
// Hard timeout
// ---------------------------------------------------------------------------

async function timeout(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  const solver = new FakeSolver(() => new Promise<SolverResult>(() => {}));
  const worker = new GenerationWorker(persistence, solver, {
    leaseMs: 60_000,
    heartbeatMs: 60_000,
    generationMaxTimeMs: 10,
  });

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => solverInput(),
  });
  assert(!result.ok, 'timeout fails the generation');
  assert(!result.ok && result.reason.startsWith('generation_timeout'), 'timeout reason');
  assertEqual(persistence.docs.get('g1')?.status, 'FAILED', 'timeout marks FAILED');
}

// ---------------------------------------------------------------------------
// Lease loss during solve
// ---------------------------------------------------------------------------

async function leaseLoss(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  persistence.renewShouldFail = true;
  const solver = new FakeSolver(async () => {
    await wait(25);
    return schedule();
  });
  const worker = new GenerationWorker(persistence, solver, {
    leaseMs: 60_000,
    heartbeatMs: 5,
  });

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => solverInput(),
  });
  assert(!result.ok, 'lease loss aborts the attempt');
  assert(!result.ok && result.reason.includes('lease_lost'), 'lease loss reason');
  assertEqual(persistence.countSchedules('g1'), 0, 'stale worker persists nothing');
  const doc = persistence.docs.get('g1');
  assertEqual(doc?.status, 'PENDING', 'attempt is returned to PENDING');
  assertEqual(doc?.generationAttemptId, null, 'attempt id is cleared');
  assert(!!doc?.lastAbandonedAttemptId, 'abandoned attempt is recorded');
}

// ---------------------------------------------------------------------------
// Stale worker during persistence
// ---------------------------------------------------------------------------

async function staleDuringPersistence(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  persistence.insertShouldFail = true;
  const solver = new FakeSolver(async () => schedule());
  const worker = new GenerationWorker(persistence, solver, {
    heartbeatMs: 60_000,
    leaseMs: 60_000,
  });

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => solverInput(),
  });
  assert(!result.ok, 'stale persistence fails the run');
  assert(
    !result.ok && result.reason.startsWith('stale_worker_during_persistence'),
    'stale persistence reason',
  );
  assertEqual(persistence.countSchedules('g1'), 0, 'no rows accepted after fence loss');
}

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

async function shutdown(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  const solver = new FakeSolver(async () => {
    await wait(50);
    return schedule();
  });
  const worker = new GenerationWorker(persistence, solver, {
    heartbeatMs: 60_000,
    leaseMs: 60_000,
  });

  const run = worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => solverInput(),
  });
  await wait(5);
  const shutdownResult = await worker.shutdown(5);
  const result = await run;

  assert(!result.ok, 'shutdown cancels the in-flight run');
  assertEqual(shutdownResult.abandoned, ['g1'], 'shutdown abandoned the attempt');
  assertEqual(persistence.countSchedules('g1'), 0, 'shutdown persists nothing');
  assertEqual(persistence.docs.get('g1')?.status, 'PENDING', 'shutdown requeues generation');
  assert(worker.isShutdownRequested(), 'shutdown flag is set');
  assertEqual(worker.getActiveRunCount(), 0, 'active run set is empty');
}

// ---------------------------------------------------------------------------
// Recovery delegation + observability
// ---------------------------------------------------------------------------

async function recoveryEvents(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  persistence.recoverExpiredLeases = async () => [
    {
      generationId: 'g1',
      attemptId: 'a1',
      action: 'promoted',
      persistedScheduleCount: 3,
    },
    { generationId: 'g2', attemptId: 'a2', action: 'abandoned' },
  ];
  const events: { generationId: string; type: string }[] = [];
  const worker = new GenerationWorker(persistence, new FakeSolver(async () => schedule()), {
    onEvent: (generationId, _event, payload) => {
      events.push({
        generationId,
        type: (payload as { type?: string }).type ?? 'unknown',
      });
    },
  });

  const results = await worker.recoverExpiredLeases(new Date());
  assertEqual(results.length, 2, 'recovery returns every action');
  assertEqual(events.length, 1, 'only promotion emits a recovered event');
  assertEqual(events[0].generationId, 'g1', 'event carries generation id');
  assertEqual(events[0].type, 'GENERATION_RECOVERED', 'event type is recovered');
}

// ---------------------------------------------------------------------------
// Lease ownership assertion before the solve
//
// A stale attempt must never burn a solve window or write anything. The
// worker verifies ownership (and renews the lease) before the solver starts.
// ---------------------------------------------------------------------------

async function ownershipAssertionBeforeSolve(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  // The lease is rejected from the very first renewal, which happens during
  // the ownership assertion right before the solve.
  persistence.renewShouldFail = true;
  const solver = new FakeSolver(async () => schedule());
  const worker = new GenerationWorker(persistence, solver, {
    leaseMs: 60_000,
    heartbeatMs: 60_000,
  });

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => solverInput(),
  });

  assert(!result.ok, 'a lost lease stops the attempt before the solve');
  assert(
    !result.ok && result.reason.includes('lease_lost'),
    `ownership assertion reason is explicit (got: ${result.ok ? 'ok' : result.reason})`,
  );
  assertEqual(solver.calls, 0, 'the solver never runs without proven ownership');
  assertEqual(persistence.countSchedules('g1'), 0, 'no rows are persisted');
  assertEqual(persistence.completeCalls, 0, 'the generation is never completed');
  assertEqual(
    persistence.docs.get('g1')?.status,
    'PENDING',
    'the attempt is returned to PENDING for a safe retry',
  );
}

// ---------------------------------------------------------------------------
// Lease renewal transport errors are tolerated, then fatal
//
// A single transport error is not proof that the lease was lost, but repeated
// errors mean ownership can no longer be proven.
// ---------------------------------------------------------------------------

async function leaseRenewalTransportError(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  persistence.renewShouldThrow = true;
  const solver = new FakeSolver(async () => {
    // Stay in the solve long enough for the heartbeat to retry the renewal.
    await wait(80);
    return schedule();
  });
  const events: string[] = [];
  const worker = new GenerationWorker(persistence, solver, {
    leaseMs: 60_000,
    heartbeatMs: 5,
    onEvent: (_generationId, _event, payload) => {
      events.push((payload as { type?: string }).type ?? 'unknown');
    },
  });

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => solverInput(),
  });

  assert(!result.ok, 'repeated renewal errors stop the attempt');
  assert(
    !result.ok && result.reason.includes('lease'),
    `renewal failure reason is explicit (got: ${result.ok ? 'ok' : result.reason})`,
  );
  assert(
    events.includes('GENERATION_LEASE_RENEWAL_FAILED'),
    'a renewal transport error is observable',
  );
  assert(events.includes('GENERATION_LEASE_LOST'), 'the lease loss is observable');
  assertEqual(persistence.completeCalls, 0, 'a lost lease never completes the generation');
  assertEqual(persistence.countSchedules('g1'), 0, 'a lost lease persists nothing');
  assert(
    persistence.renewCalls >= MAX_CONSECUTIVE_LEASE_RENEWAL_FAILURES,
    'the worker retries the renewal before giving up',
  );
}

// ---------------------------------------------------------------------------
// Lease observability
// ---------------------------------------------------------------------------

async function leaseObservability(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  const solver = new FakeSolver(async () => schedule());
  const events: string[] = [];
  const worker = new GenerationWorker(persistence, solver, {
    leaseMs: 60_000,
    heartbeatMs: 60_000,
    onEvent: (_generationId, _event, payload) => {
      events.push((payload as { type?: string }).type ?? 'unknown');
    },
  });

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => solverInput(),
  });

  assert(result.ok, 'the observable happy path still succeeds');
  assert(events.includes('GENERATION_ATTEMPT_CLAIMED'), 'the claim is observable');
  assert(events.includes('GENERATION_ATTEMPT_STARTED'), 'the start of the solve is observable');
  assert(events.includes('GENERATION_COMPLETED'), 'the completion is observable');
  assert(persistence.renewCalls >= 1, 'the lease is renewed before the solve');
}

// ---------------------------------------------------------------------------
// Never COMPLETED before the schedules are persisted
// ---------------------------------------------------------------------------

async function neverCompletedBeforePersisted(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  // The persistence port accepts the rows but the expected count can never
  // match, so the promotion must be rejected.
  persistence.insertShouldFail = true;
  const solver = new FakeSolver(async () => schedule());
  const worker = new GenerationWorker(persistence, solver, {
    leaseMs: 60_000,
    heartbeatMs: 60_000,
  });

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => solverInput(),
  });

  assert(!result.ok, 'an incomplete persistence never succeeds');
  assertEqual(persistence.completeCalls, 0, 'the promotion is never attempted');
  assert(
    persistence.docs.get('g1')?.status !== 'COMPLETED',
    'the generation is never marked COMPLETED without persisted schedules',
  );
}

// ---------------------------------------------------------------------------
// Never FAILED while another owner legitimately runs
//
// A worker whose lease was stolen must not be able to mark the generation
// FAILED: the persistence port fences the write on the attempt id and the
// live lease.
// ---------------------------------------------------------------------------

async function neverFailsAnotherOwner(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  const solver = new FakeSolver(async () => {
    // Another worker takes over the generation while this attempt solves.
    const doc = persistence.docs.get('g1');
    if (doc) {
      persistence.docs.set('g1', {
        ...doc,
        status: 'GENERATING',
        generationAttemptId: 'other-attempt',
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
    }
    await wait(5);
    return failedResult('solver could not find a timetable');
  });
  const worker = new GenerationWorker(persistence, solver, {
    leaseMs: 60_000,
    heartbeatMs: 60_000,
  });

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => solverInput(),
  });

  assert(!result.ok, 'the stale worker does not succeed');
  assertEqual(
    persistence.docs.get('g1')?.generationAttemptId,
    'other-attempt',
    'the new owner keeps the generation',
  );
  assertEqual(
    persistence.docs.get('g1')?.status,
    'GENERATING',
    'a stale worker never fails a generation that another owner runs',
  );
  assert(
    persistence.docs.get('g1')?.failureReport !== 'solver could not find a timetable',
    'the stale worker never writes its own failure report',
  );
}

// ---------------------------------------------------------------------------
// Phase 2G.109: independent integrity gates
// ---------------------------------------------------------------------------

async function infeasibleNeverPromoted(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  const solver = new FakeSolver(async () => failedResult('No legal placement exists'));
  const worker = new GenerationWorker(persistence, solver, {
    leaseMs: 60_000,
    heartbeatMs: 60_000,
  });

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => multiInput(),
  });

  assert(!result.ok, 'infeasible result: generation fails');
  assert(
    !result.ok && result.reason.startsWith('solve_failed'),
    'infeasible result: failure reason is solve_failed',
  );
  assertEqual(persistence.beginCalls, 0, 'infeasible result: persistence never starts');
  assertEqual(persistence.completeCalls, 0, 'infeasible result: promotion is never attempted');
  assertEqual(persistence.countSchedules('g1'), 0, 'infeasible result: no staging rows');
  assertEqual(persistence.docs.get('g1')?.status, 'FAILED', 'infeasible result: marked FAILED');
}

async function prePersistIntegrityFailure(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  const solver = new FakeSolver(async () => conflictingSchedules());
  const events: { stage?: string; ok?: boolean; issues?: number }[] = [];
  const worker = new GenerationWorker(persistence, solver, {
    leaseMs: 60_000,
    heartbeatMs: 60_000,
    onEvent: (_generationId, event, payload) => {
      if (event === 'schedule_integrity') {
        events.push(payload as { stage?: string; ok?: boolean; issues?: number });
      }
    },
  });

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => multiInput(),
  });

  assert(!result.ok, 'pre-persist integrity failure: generation fails');
  assert(
    !result.ok && result.reason.startsWith('schedule_integrity_failed'),
    'pre-persist integrity failure: explicit reason',
  );
  assertEqual(persistence.beginCalls, 0, 'pre-persist integrity failure: persistence never starts');
  assertEqual(persistence.countSchedules('g1'), 0, 'pre-persist integrity failure: zero staging rows');
  assertEqual(persistence.completeCalls, 0, 'pre-persist integrity failure: never promotes');
  assertEqual(persistence.docs.get('g1')?.status, 'FAILED', 'pre-persist integrity failure: marked FAILED');
  assert(
    persistence.docs.get('g1')?.failureReport?.includes('pre-persist') ?? false,
    'pre-persist integrity failure: report names the stage',
  );
  assert(
    persistence.docs.get('g1')?.failureReport?.includes('STAFF_DOUBLE_BOOKED') ?? false,
    'pre-persist integrity failure: report names the conflict',
  );
  assert(
    events.some((event) => event.stage === 'pre_persist' && event.ok === false),
    'pre-persist integrity failure: observable event',
  );
}

async function prePromotionFailureDiscardsStaging(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  persistence.mutateStoredRowsAfterInsert = (rows) => {
    const second = rows.find((row) => row.teachingAssignmentId === assignmentB._id);
    if (second) {
      second.dayOfWeek = 1;
      second.startPeriodNo = 1;
      second.endPeriodNo = 1;
    }
  };
  const solver = new FakeSolver(async () => twoValidSchedules());
  const worker = new GenerationWorker(persistence, solver, {
    leaseMs: 60_000,
    heartbeatMs: 60_000,
  });

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => multiInput(),
  });

  assert(!result.ok, 'pre-promotion failure: generation fails');
  assert(
    !result.ok && result.reason.startsWith('schedule_integrity_failed'),
    'pre-promotion failure: explicit reason',
  );
  assertEqual(persistence.beginCalls, 1, 'pre-promotion failure: rows were staged first');
  assertEqual(persistence.countSchedules('g1'), 0, 'pre-promotion failure: invalid staging rows discarded');
  assertEqual(persistence.completeCalls, 0, 'pre-promotion failure: promotion never attempted');
  assertEqual(persistence.docs.get('g1')?.status, 'FAILED', 'pre-promotion failure: marked FAILED');
  assert(
    persistence.docs.get('g1')?.failureReport?.includes('pre-promotion') ?? false,
    'pre-promotion failure: report names the stage',
  );
}

async function promotionFenceBlocksInvalidRows(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  persistence.mutateStoredRowsBeforeComplete = () => {
    const rows = persistence.schedules.get('g1') ?? [];
    const second = rows.find((row) => row.teachingAssignmentId === assignmentB._id);
    if (second) {
      second.dayOfWeek = 1;
      second.startPeriodNo = 1;
      second.endPeriodNo = 1;
    }
  };
  const solver = new FakeSolver(async () => twoValidSchedules());
  const worker = new GenerationWorker(persistence, solver, {
    leaseMs: 60_000,
    heartbeatMs: 60_000,
  });

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => multiInput(),
  });

  assert(!result.ok, 'promotion fence: generation fails');
  assert(
    !result.ok && result.reason.startsWith('schedule_integrity_failed'),
    'promotion fence: explicit reason',
  );
  assertEqual(persistence.completeCalls, 1, 'promotion fence: promotion was attempted once');
  assertEqual(persistence.countSchedules('g1'), 0, 'promotion fence: invalid staging rows discarded');
  assertEqual(persistence.docs.get('g1')?.status, 'FAILED', 'promotion fence: marked FAILED');
}

async function roomAllocationCannotBypassIntegrity(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  const solver = new FakeSolver(async () => twoValidSchedules());
  const worker = new GenerationWorker(persistence, solver, {
    leaseMs: 60_000,
    heartbeatMs: 60_000,
    allocateRooms: async (rows) => {
      const allocated = rows.map((row) => ({
        ...row,
        roomId: 'room-1',
        roomNumber: 'R101',
        roomType: 'CLASS' as const,
        building: 'MAIN' as const,
        roomFloor: 0,
        roomCapacity: 100,
        cohortSize: 50,
        capacityStatus: 'KNOWN' as const,
      }));
      const second = allocated.find((row) => row.teachingAssignmentId === assignmentB._id);
      if (second) {
        second.dayOfWeek = 1;
        second.startPeriodNo = 1;
        second.endPeriodNo = 1;
      }
      return {
        rows: allocated,
        report: { assigned: allocated.length, unallocated: 0, issues: [] },
      };
    },
  });

  const result = await worker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => multiInput(),
  });

  assert(!result.ok, 'room allocation bypass: generation fails');
  assert(
    !result.ok && result.reason.startsWith('schedule_integrity_failed'),
    'room allocation bypass: explicit reason',
  );
  assertEqual(persistence.beginCalls, 0, 'room allocation bypass: nothing is staged');
  assertEqual(persistence.countSchedules('g1'), 0, 'room allocation bypass: zero staging rows');
  assertEqual(persistence.docs.get('g1')?.status, 'FAILED', 'room allocation bypass: marked FAILED');
}

async function retryAfterInvalidAttemptUsesNewAttempt(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  let mutateInsertedRows = true;
  persistence.mutateStoredRowsAfterInsert = (rows) => {
    if (!mutateInsertedRows) return;
    const second = rows.find((row) => row.teachingAssignmentId === assignmentB._id);
    if (second) {
      second.dayOfWeek = 1;
      second.startPeriodNo = 1;
      second.endPeriodNo = 1;
    }
  };

  const firstWorker = new GenerationWorker(
    persistence,
    new FakeSolver(async () => twoValidSchedules()),
    { leaseMs: 60_000, heartbeatMs: 60_000 },
  );
  const first = await firstWorker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => multiInput(),
  });
  assert(!first.ok, 'retry isolation: first attempt fails integrity validation');
  const firstAttemptId = persistence.docs.get('g1')?.generationAttemptId ?? '';
  assert(firstAttemptId.length > 0, 'retry isolation: first attempt id recorded');
  assertEqual(persistence.countSchedules('g1'), 0, 'retry isolation: invalid rows discarded');

  mutateInsertedRows = false;
  const secondWorker = new GenerationWorker(
    persistence,
    new FakeSolver(async () => twoValidSchedules()),
    { leaseMs: 60_000, heartbeatMs: 60_000 },
  );
  const second = await secondWorker.runGeneration({
    generationId: 'g1',
    termId: 'term-1',
    scope: null,
    loadSolverInput: async () => multiInput(),
  });

  assert(second.ok, 'retry isolation: the retry succeeds');
  if (!second.ok) return;
  assert(second.attemptId !== firstAttemptId, 'retry isolation: retry uses a new attempt id');
  const rows = persistence.schedules.get('g1') ?? [];
  assertEqual(rows.length, 2, 'retry isolation: only the retry rows are stored');
  assert(
    rows.every((row) => row.generationAttemptId === second.attemptId),
    'retry isolation: no row from the invalid attempt is reused',
  );
  assertEqual(persistence.docs.get('g1')?.status, 'COMPLETED', 'retry isolation: retry completes');
}

async function repositoryValidateRowsFence(): Promise<void> {
  const persistence = new FakePersistence(generationDoc());
  const attemptId = 'attempt-fence';
  const rows = attemptRows(attemptId);
  const hash = 'hash-fence';

  const claim = await persistence.claimGeneration({
    generationId: 'g1',
    expectedStatuses: ['PENDING'],
    attemptId,
    leaseExpiresAt: new Date(Date.now() + 60_000),
  });
  assert(claim.ok, 'repository fence: claim succeeds');
  await persistence.markSolving({ generationId: 'g1', attemptId });
  await persistence.beginPersistence({
    generationId: 'g1',
    attemptId,
    expectedScheduleCount: rows.length,
    resultHash: hash,
  });
  await persistence.insertSchedules(rows);

  const blocked = await persistence.completeGeneration({
    generationId: 'g1',
    attemptId,
    expectedScheduleCount: rows.length,
    resultHash: hash,
    finishedAt: new Date(),
    validateRows: () => ['STAFF_DOUBLE_BOOKED'],
  });
  assert(
    !blocked.ok && blocked.reason === 'integrity_failed',
    'repository fence: validator failure blocks promotion',
  );
  assertEqual(
    persistence.docs.get('g1')?.status,
    'GENERATING',
    'repository fence: blocked promotion leaves the generation unpromoted',
  );
  assertEqual(
    persistence.countSchedules('g1'),
    rows.length,
    'repository fence: blocked rows remain for the worker to discard',
  );

  const promoted = await persistence.completeGeneration({
    generationId: 'g1',
    attemptId,
    expectedScheduleCount: rows.length,
    resultHash: hash,
    finishedAt: new Date(),
    validateRows: () => [],
  });
  assert(promoted.ok, 'repository fence: a passing validator allows promotion');
  assertEqual(
    persistence.docs.get('g1')?.status,
    'COMPLETED',
    'repository fence: passing validator promotes',
  );
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  await happyPath();
  await claimRejected();
  await solverFailure();
  await validationFailure();
  await timeout();
  await leaseLoss();
  await staleDuringPersistence();
  await shutdown();
  await recoveryEvents();
  await ownershipAssertionBeforeSolve();
  await leaseRenewalTransportError();
  await leaseObservability();
  await neverCompletedBeforePersisted();
  await neverFailsAnotherOwner();
  await infeasibleNeverPromoted();
  await prePersistIntegrityFailure();
  await prePromotionFailureDiscardsStaging();
  await promotionFenceBlocksInvalidRows();
  await roomAllocationCannotBypassIntegrity();
  await retryAfterInvalidAttemptUsesNewAttempt();
  await repositoryValidateRowsFence();

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
}

void main();
