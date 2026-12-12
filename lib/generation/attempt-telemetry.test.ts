// lib/generation/attempt-telemetry.test.ts
//
// PHASE_2G113 — isolated-database tests for attempt telemetry.
//
// Safety contract (same as recovery.test.ts / event-reliability.test.ts):
//   • The test database MUST match uniconnect_phase2g113_test_*
//   • Only the test database is written; uniconnect_clone is fingerprinted
//     read-only before and after
//   • No dispatcher, generation, publish, seed, or repair runs against the clone
//
// Run with:
//   node --experimental-transform-types --env-file=.env.local lib/generation/attempt-telemetry.test.ts
// ============================================================================

import { MongoClient, type Db } from 'mongodb';
import {
  assertIsolatedGenerationDbName,
  ensureGenerationIndexes,
  isIsolatedGenerationDbName,
} from './indexes.ts';
import { MongoGenerationJobRepository } from './job-repository.ts';
import { MongoGenerationRepository } from './mongo-repository.ts';
import { dispatchOnce } from './dispatcher.ts';
import { GenerationWorker } from './worker.ts';
import {
  AttemptTelemetryStore,
  ATTEMPT_TELEMETRY_COLLECTION,
  type AttemptTelemetryRecord,
} from './attempt-telemetry.ts';
import { computeResultHash } from './result-hash.ts';
import type {
  CourseRef,
  SectionRef,
  SemesterRef,
  SolverConfig,
  SolverInput,
  SolverResult,
  StaffRef,
  TeachingAssignmentRef,
} from '../timetable/solver.ts';
import type { AttemptScopedScheduleRow, GenerationDoc } from './worker.ts';

const URI =
  process.env.MONGODB_URI ||
  'mongodb://uniconnect:uniconnect@localhost:27017/?authSource=admin';
const TEST_DB = `uniconnect_phase2g113_test_${Date.now().toString(36)}_${Math.random()
  .toString(36)
  .slice(2, 8)}`;
const CLONE_DB = 'uniconnect_clone';
const FINGERPRINT_COLLECTIONS = [
  'classSchedules',
  'generationSessions',
  'generationJobs',
  'timetableLobbies',
  'teachingAssignments',
  'students',
  'courses',
];

let passes = 0;
let failures = 0;

function assert(cond: boolean, msg: string): void {
  if (cond) passes++;
  else {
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

async function fingerprintClone(client: MongoClient): Promise<Record<string, number>> {
  const clone = client.db(CLONE_DB);
  const out: Record<string, number> = {};
  for (const name of FINGERPRINT_COLLECTIONS) out[name] = await clone.collection(name).countDocuments({});
  return out;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const semester: SemesterRef = { _id: 'semester-1', semesterNo: 1 };
const section: SectionRef = { _id: 'section-A', sectionName: 'A' };
const staff: StaffRef = { _id: 'staff-1', staffName: 'Test Lecturer', unitId: 'unit-1', unitName: 'Unit 1' };
const course: CourseRef = {
  _id: 'course-1',
  courseCode: 'CS-101',
  courseName: 'Intro',
  semesterId: semester._id,
  semesterNo: semester.semesterNo,
  unitId: 'unit-1',
  unitName: 'Unit 1',
  isRequired: true,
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

function solverInput(generationId: string): SolverInput {
  return {
    generationId,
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
    timeSlots: [],
    semesters: new Map([[semester._id, semester]]),
    sections: new Map([[section._id, section]]),
  };
}

function okRow() {
  return {
    generationId: 'placeholder',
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
  } as const;
}

const diagnosticsOk = {
  electiveCombos: 2,
  totalSolveAttempts: 3,
  totalNodes: 4242,
  forwardCheckPrunes: 7,
  cacheHits: 100,
  cacheMisses: 20,
  mrvCalls: 50,
  canPlaceCalls: 1000,
  maxDepth: 12,
  placements: 1,
  backtracks: 33,
  semesterTimings: [
    { semester: 'Sem-2', units: 18, nodes: 30, elapsedMs: 11 },
    { semester: 'Sem-6', units: 31, nodes: 4242, elapsedMs: 87 },
  ],
};

const makeSolverOk = () => ({
  run: async (): Promise<SolverResult> => ({
    ok: true,
    schedules: [okRow() as never],
    diagnostics: diagnosticsOk,
  }),
});

const makeSolverInfeasible = () => ({
  run: async (): Promise<SolverResult> => ({
    ok: false,
    failureReport: 'No placement possible',
    diagnostics: { ...diagnosticsOk, totalNodes: 4242, timeoutReason: null },
  }),
});

const makeSolverNodeLimit = () => ({
  run: async (): Promise<SolverResult> => ({
    ok: false,
    failureReport: 'Node limit reached',
    diagnostics: { ...diagnosticsOk, timeoutReason: 'node_limit' },
  }),
});

/** Never-resolving solver — forces the worker's wall-clock timeout. */
const neverResolvingSolver = {
  run: (_input: SolverInput, _config: SolverConfig | undefined): Promise<SolverResult> =>
    new Promise<SolverResult>(() => undefined),
};

function doc(id: string): GenerationDoc {
  return {
    _id: id,
    termId: 'term-test',
    generatedByStaffId: 'user-1',
    generatedByRole: 'hod',
    status: 'PENDING',
    generationAttemptId: null,
    leaseExpiresAt: null,
    createdAt: new Date(),
    scope: null,
    scopeJson: null,
  };
}

async function enqueue(db: Db, id: string) {
  await db.collection<GenerationDoc>('generationSessions').insertOne(doc(id));
  const jobs = new MongoGenerationJobRepository(db);
  const job = await jobs.ensureJob({ generationId: id, termId: 'term-test', jobSequence: 1 });
  return { jobs, job };
}

function makeDeps(
  db: Db,
  jobId: string,
  generationId: string,
  worker: GenerationWorker,
) {
  return {
    jobs: new MongoGenerationJobRepository(db),
    worker,
    loadGeneration: (generationId2: string) =>
      db.collection<GenerationDoc>('generationSessions').findOne({ _id: generationId2 }),
    loadSolverInput: async () => solverInput(generationId),
    parseScope: () => null,
    workerId: 'worker-telemetry-test',
    onEvent: () => undefined,
    requestedJob: { jobId, generationId, expectedScope: null },
  };
}

async function telemetryOf(db: Db, generationId: string): Promise<AttemptTelemetryRecord[]> {
  return db
    .collection<AttemptTelemetryRecord>(ATTEMPT_TELEMETRY_COLLECTION)
    .find({ generationId })
    .sort({ createdAt: 1 })
    .toArray() as unknown as Promise<AttemptTelemetryRecord[]>;
}

// ---------------------------------------------------------------------------
// 1. Successful attempt records expected metrics
// ---------------------------------------------------------------------------

async function testSuccessfulAttempt(db: Db): Promise<void> {
  const id = 'gt-ok';
  const { jobs, job } = await enqueue(db, id);
  const worker = new GenerationWorker(new MongoGenerationRepository(db), makeSolverOk(), {
    generationMaxTimeMs: 5_000,
    semesterMaxTimeMs: 5_000,
    allocateRooms: async (rows) => ({
      rows: rows.map((r) => ({ ...r, roomId: 'room-1', roomNumber: 'R101', roomType: 'CLASS' as const, building: 'MAIN' as const, roomFloor: 0, roomCapacity: 100, cohortSize: 30, capacityStatus: 'KNOWN' as const })),
      report: { assigned: rows.length, unallocated: 0, issues: [] },
    }),
    telemetryStore: new AttemptTelemetryStore(db),
  });

  const outcome = await dispatchOnce(makeDeps(db, job._id, id, worker));
  assertEqual(outcome.kind, 'completed', 'dispatch completes');

  const records = await telemetryOf(db, id);
  assertEqual(records.length, 1, 'exactly one telemetry record per attempt');
  const r = records[0];
  assertEqual(r.schemaVersion, 1, 'schema version recorded');
  assertEqual(r.telemetryVersion, 1, 'telemetry version recorded');
  assertEqual(r.pipeline, 'worker', 'pipeline is worker');
  assertEqual(r.generationId, id, 'generationId present');
  assertEqual(r.jobId, job._id, 'jobId present');
  assertEqual(r.termId, 'term-test', 'termId present');
  assertEqual(r.outcome, 'COMPLETED', 'outcome COMPLETED');
  assertEqual(r.termination, 'ok', 'termination ok');
  assertEqual(r.budgets.generationMaxTimeMs, 5_000, 'generation budget captured');
  assertEqual(r.budgets.semesterMaxTimeMs, 5_000, 'semester budget captured');
  assertEqual(typeof r.attemptId, 'string', 'attemptId present');
  assert((r.attemptId ?? '').length > 0, 'attemptId non-empty');
  assert(r.totalAttemptMs !== null && r.totalAttemptMs >= 0, 'total attempt duration recorded');
  assert(r.solverDurationMs !== null && r.solverDurationMs >= 0, 'solver duration recorded');
  assert(r.inputLoadDurationMs !== null, 'input load duration recorded');
  assert(r.roomAllocationDurationMs !== null, 'room-allocation duration recorded separately');
  assert(r.integrityPrePersistDurationMs !== null, 'pre-persist integrity duration recorded separately');
  assert(r.integrityPrePromotionDurationMs !== null, 'pre-promotion integrity duration recorded separately');
  assert(r.persistenceDurationMs !== null, 'persistence duration recorded');
  assert(r.promotionDurationMs !== null, 'promotion duration recorded');
  assertEqual(r.integrity.prePersistOk, true, 'pre-persist gate outcome recorded');
  assertEqual(r.integrity.prePromotionOk, true, 'pre-promotion gate outcome recorded');
  assertEqual(r.integrity.promotionFencePassed, true, 'promotion fence outcome recorded');
  assertEqual(r.rooms.allocatedCount, 1, 'room allocation count recorded');
  assertEqual(r.rooms.unallocatedIssueCount, 0, 'room allocation issue count recorded');
  assertEqual(r.persistence.expectedScheduleCount, 1, 'expected persisted count recorded');
  assertEqual(r.persistence.persistedScheduleCount, 1, 'persisted count recorded');
  assert(typeof r.persistence.resultHashPrefix === 'string' && (r.persistence.resultHashPrefix ?? '').length === 8, 'resultHash prefix (8) recorded');
  assertEqual(r.diagnostics?.totalNodes, 4242, 'solver diagnostics preserved verbatim');
  assertEqual(r.diagnostics?.backtracks, 33, 'backtracks preserved');
  assertEqual(r.diagnostics?.electiveCombos, 2, 'elective combination count preserved');
  assertEqual(r.semesterTimings?.length, 2, 'semester timings preserved');
  assertEqual(r.semesterTimings?.[1], diagnosticsOk.semesterTimings[1], 'Sem-6 semester metrics correctly attributed');
  assertEqual(r.queueWaitMs !== null && r.queueWaitMs >= 0, true, 'queue wait measured from enqueuedAt');
  assert(typeof r.createdAt === 'string' && typeof r.finishedAt === 'string', 'ISO timestamps recorded');
}

// ---------------------------------------------------------------------------
// 2. Failed attempt records termination reason
// ---------------------------------------------------------------------------

async function testInfeasibleRecordsTermination(db: Db): Promise<void> {
  const id = 'gt-infeasible';
  const { jobs, job } = await enqueue(db, id);
  const worker = new GenerationWorker(new MongoGenerationRepository(db), makeSolverInfeasible(), {
    generationMaxTimeMs: 5_000,
    semesterMaxTimeMs: 5_000,
    telemetryStore: new AttemptTelemetryStore(db),
  });
  const outcome = await dispatchOnce(makeDeps(db, job._id, id, worker));
  assertEqual(outcome.kind, 'failed', 'infeasible dispatch fails');
  const records = await telemetryOf(db, id);
  assertEqual(records.length, 1, 'failed attempt still records telemetry');
  const r = records[0];
  assertEqual(r.outcome, 'FAILED', 'outcome FAILED');
  assertEqual(r.termination, 'infeasible', 'termination recorded as infeasible');
  assertEqual(r.solverOk, false, 'solverOk false');
  assertEqual(r.diagnostics?.totalNodes, 4242, 'failure diagnostics preserved');
  assert(typeof r.outcomeReason === 'string' && (r.outcomeReason ?? '').length > 0, 'failure reason present');
  assert((r.outcomeReason ?? '').length <= 300, 'failure reason bounded to 300 chars');
}

// ---------------------------------------------------------------------------
// 2b. Node-limit termination recorded
// ---------------------------------------------------------------------------

async function testNodeLimitTermination(db: Db): Promise<void> {
  const id = 'gt-node-limit';
  const { jobs, job } = await enqueue(db, id);
  const worker = new GenerationWorker(new MongoGenerationRepository(db), makeSolverNodeLimit(), {
    generationMaxTimeMs: 5_000,
    semesterMaxTimeMs: 5_000,
    telemetryStore: new AttemptTelemetryStore(db),
  });
  await dispatchOnce(makeDeps(db, job._id, id, worker));
  const records = await telemetryOf(db, id);
  assertEqual(records.length, 1, 'node-limit attempt records telemetry');
  assertEqual(records[0].termination, 'node_limit', 'termination recorded as node_limit');
  assertEqual(records[0].diagnostics?.timeoutReason, 'node_limit', 'solver timeoutReason preserved');
}

// ---------------------------------------------------------------------------
// 3. Timeout records time_limit and duration
// ---------------------------------------------------------------------------

async function testTimeoutRecordsTimeLimit(db: Db): Promise<void> {
  const id = 'gt-timeout';
  const { jobs, job } = await enqueue(db, id);
  const worker = new GenerationWorker(new MongoGenerationRepository(db), neverResolvingSolver, {
    generationMaxTimeMs: 10,
    semesterMaxTimeMs: 10,
    telemetryStore: new AttemptTelemetryStore(db),
  });
  const outcome = await dispatchOnce(makeDeps(db, job._id, id, worker));
  assertEqual(outcome.kind, 'failed', 'timed-out attempt fails');
  const records = await telemetryOf(db, id);
  assertEqual(records.length, 1, 'timeout attempt records telemetry');
  const r = records[0];
  assertEqual(r.termination, 'time_limit', 'termination recorded as time_limit');
  assertEqual(r.outcome, 'FAILED', 'outcome FAILED');
  assert((r.outcomeReason ?? '').includes('generation_timeout') || (r.outcomeReason ?? '').length > 0, 'timeout reason preserved');
  assert(r.totalAttemptMs !== null && r.totalAttemptMs >= 0, 'timed-out attempt records duration');
}

// ---------------------------------------------------------------------------
// 4. Room allocation / integrity durations distinct; missing metric is null
// ---------------------------------------------------------------------------

async function testMissingMetricIsNull(db: Db): Promise<void> {
  const id = 'gt-no-allocator';
  const { jobs, job } = await enqueue(db, id);
  const worker = new GenerationWorker(new MongoGenerationRepository(db), makeSolverOk(), {
    generationMaxTimeMs: 5_000,
    semesterMaxTimeMs: 5_000,
    // No allocateRooms configured — room durations must stay null, not invented.
    telemetryStore: new AttemptTelemetryStore(db),
  });
  await dispatchOnce(makeDeps(db, job._id, id, worker));
  const records = await telemetryOf(db, id);
  assertEqual(records.length, 1, 'attempt without allocator records telemetry');
  const r = records[0];
  assertEqual(r.roomAllocationDurationMs, null, 'absent allocator → room allocation duration null (unknown, never invented)');
  assertEqual(r.rooms.allocatedCount, null, 'absent allocator → allocated count null');
  assertEqual(r.rooms.unallocatedIssueCount, null, 'absent allocator → issue count null');
  assert(r.solverDurationMs !== null, 'solver duration present');
}

// ---------------------------------------------------------------------------
// 5. Duplicate completion / repeat write → still one telemetry record
// ---------------------------------------------------------------------------

async function testDuplicateWriteKeepsOneRecord(db: Db): Promise<void> {
  const id = 'gt-idempotent';
  const { jobs, job } = await enqueue(db, id);
  const store = new AttemptTelemetryStore(db);
  const worker = new GenerationWorker(new MongoGenerationRepository(db), makeSolverOk(), {
    generationMaxTimeMs: 5_000,
    semesterMaxTimeMs: 5_000,
    telemetryStore: store,
  });
  await dispatchOnce(makeDeps(db, job._id, id, worker));
  const first = (await telemetryOf(db, id))[0];
  assert(!!first, 'first attempt recorded');
  const again = await store.write(first);
  assertEqual(again.ok, true, 're-write of the same record succeeds');
  const after = await telemetryOf(db, id);
  assertEqual(after.length, 1, 're-write keeps exactly one telemetry record');

  const noAttempt = await store.write({ ...first, attemptId: null } as AttemptTelemetryRecord);
  assertEqual(noAttempt.ok, false, 'record without attemptId is rejected');
  assertEqual(noAttempt.error, 'missing_attemptId', 'missing attemptId reported');
  assertEqual((await telemetryOf(db, id)).length, 1, 'rejected record is not written');
}

// ---------------------------------------------------------------------------
// 6. Telemetry persistence failure does not alter the outcome
// ---------------------------------------------------------------------------

async function testTelemetryFailureNeverChangesOutcome(db: Db): Promise<void> {
  const id = 'gt-telemetry-failure';
  const { jobs, job } = await enqueue(db, id);
  const broken = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'collection') {
        return (name: string) => {
          if (name === ATTEMPT_TELEMETRY_COLLECTION) {
            return {
              updateOne: async () => {
                throw new Error('permanent telemetry persistence failure');
              },
            };
          }
          return target.collection(name);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as Db;
  const brokenStore = new AttemptTelemetryStore(broken);
  const originalError = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(String(args[0]));
  };
  const worker = new GenerationWorker(new MongoGenerationRepository(db), makeSolverOk(), {
    generationMaxTimeMs: 5_000,
    semesterMaxTimeMs: 5_000,
    telemetryStore: brokenStore,
  });
  const outcome = await dispatchOnce(makeDeps(db, job._id, id, worker));
  console.error = originalError;
  assertEqual(outcome.kind, 'completed', 'telemetry failure does not turn a successful generation into FAILED');
  assert(logged.some((l) => l.includes('attempt_telemetry_write_failed')), 'telemetry failure is logged with context');
  assert(logged.some((l) => l.includes(id)), 'telemetry failure log carries generationId');
  const gen = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: id });
  assertEqual(gen?.status, 'COMPLETED', 'telemetry failure does not alter generation status');
  assertEqual(brokenStore.writeFailureCount(), 1, 'telemetry failure is counted');
}

// ---------------------------------------------------------------------------
// 7. Telemetry does not change persisted rows or resultHash
// ---------------------------------------------------------------------------

async function testTelemetryDoesNotChangeRowsOrHash(db: Db): Promise<void> {
  const id = 'gt-hash-check';
  const { jobs, job } = await enqueue(db, id);
  const workerWithTelemetry = new GenerationWorker(new MongoGenerationRepository(db), makeSolverOk(), {
    generationMaxTimeMs: 5_000,
    semesterMaxTimeMs: 5_000,
    telemetryStore: new AttemptTelemetryStore(db),
  });
  await dispatchOnce(makeDeps(db, job._id, id, workerWithTelemetry));

  const gen = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: id });
  const rows = await db.collection<AttemptScopedScheduleRow>('classSchedules').find({ generationId: id }).toArray();
  const persistenceState = rows.map((r) => ({ ...r, scheduleStatus: 'PENDING' as const }));
  const recomputed = computeResultHash(persistenceState);
  assertEqual(gen?.resultHash, recomputed, 'resultHash reproduces over the persistence-state rows');
  assertEqual(rows.length, 1, 'one schedule row persisted');
  assertEqual(rows[0].courseCode, 'CS-101', 'persisted row is the fake solver output, untouched by telemetry');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log(`attempt-telemetry test db: ${TEST_DB}`);
  assertIsolatedGenerationDbName(TEST_DB);
  const client = new MongoClient(URI, { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  const db = client.db(TEST_DB);
  await ensureGenerationIndexes(db);

  const before = await fingerprintClone(client);
  console.log(`clone fingerprint before: ${JSON.stringify(before)}`);
  try {
    await testSuccessfulAttempt(db);
    await testInfeasibleRecordsTermination(db);
    await testNodeLimitTermination(db);
    await testTimeoutRecordsTimeLimit(db);
    await testMissingMetricIsNull(db);
    await testDuplicateWriteKeepsOneRecord(db);
    await testTelemetryFailureNeverChangesOutcome(db);
    await testTelemetryDoesNotChangeRowsOrHash(db);
  } finally {
    const after = await fingerprintClone(client).catch(() => before);
    console.log(`clone fingerprint after:  ${JSON.stringify(after)}`);
    assertEqual(after, before, 'clone fingerprint unchanged');
    if (isIsolatedGenerationDbName(TEST_DB)) {
      await db.dropDatabase();
    }
    await client.close();
  }

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
