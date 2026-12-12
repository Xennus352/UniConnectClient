// lib/generation/event-reliability.test.ts
//
// PHASE_2G112 — isolated-database integration tests for the durable,
// idempotent generation event pipeline.
//
// Safety contract (same as recovery.test.ts):
//   • The test database MUST match uniconnect_phase2g112_test_*
//   • Only the test database is written; uniconnect_clone is fingerprinted
//     read-only before and after
//   • No dispatcher, generation, publish, seed, or repair runs against the clone
//
// Run with:
//   node --experimental-transform-types --env-file=.env.local lib/generation/event-reliability.test.ts
// ============================================================================

import { MongoClient, type Db } from 'mongodb';
import {
  assertIsolatedGenerationDbName,
  ensureGenerationIndexes,
  isIsolatedGenerationDbName,
} from './indexes.ts';
import { MongoGenerationJobRepository } from './job-repository.ts';
import { MongoGenerationRepository } from './mongo-repository.ts';
import { dispatchOnce, type DispatcherDeps } from './dispatcher.ts';
import { GenerationWorker } from './worker.ts';
import { GenerationEventStore, eventKeyOf } from './event-store.ts';
import {
  WorkerEventCollector,
  mergeCompletedPayload,
  normalizeDispatchEvent,
  type DispatcherEventLike,
} from './event-adapter.ts';
import { buildEventsQuery } from './event-query.ts';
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
const TEST_DB = `uniconnect_phase2g112_test_${Date.now().toString(36)}_${Math.random()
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

/** The fake solver returns one deterministic LECTURE row with diagnostics. */
const fakeSolverOk = {
  run: async (_input: SolverInput, _config: SolverConfig | undefined): Promise<SolverResult> => ({
    ok: true as const,
    schedules: [
      {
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
      },
    ],
    diagnostics: {
      electiveCombos: 0,
      totalSolveAttempts: 1,
      totalNodes: 4242,
      forwardCheckPrunes: 0,
      cacheHits: 0,
      cacheMisses: 0,
      mrvCalls: 1,
      canPlaceCalls: 1,
      maxDepth: 1,
      placements: 1,
      backtracks: 0,
    },
  }),
};

async function insertGeneration(db: Db, id: string): Promise<GenerationDoc> {
  const doc: GenerationDoc = {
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
  await db.collection<GenerationDoc>('generationSessions').insertOne(doc);
  return doc;
}

// ---------------------------------------------------------------------------
// The dispatcher path with the production wiring (worker → collector → store)
// ---------------------------------------------------------------------------

async function testLiveDispatcherPath(db: Db): Promise<void> {
  const id = 'g-event-reliability';
  const generation = await insertGeneration(db, id);
  const jobs = new MongoGenerationJobRepository(db);
  const job = await jobs.ensureJob({ generationId: id, termId: 'term-test', jobSequence: 1 });

  const store = new GenerationEventStore(db);
  const collector = new WorkerEventCollector();

  const worker = new GenerationWorker(new MongoGenerationRepository(db), fakeSolverOk, {
    generationMaxTimeMs: 5_000,
    semesterMaxTimeMs: 5_000,
    onEvent: (generationId, event, payload) => collector.capture(generationId, event, payload),
  });

  const deps: DispatcherDeps = {
    jobs,
    worker,
    loadGeneration: (generationId: string) =>
      db.collection<GenerationDoc>('generationSessions').findOne({ _id: generationId }),
    loadSolverInput: async () => solverInput(id),
    parseScope: () => null,
    workerId: 'worker-event-test',
    onEvent: (event: DispatcherEventLike) => {
      const merged = mergeCompletedPayload(event, collector.snapshot());
      console.log(JSON.stringify({ scope: 'test', ...merged }));
      const normalized = normalizeDispatchEvent(merged);
      if (normalized) store.append(normalized);
    },
    requestedJob: { jobId: job._id, generationId: id, expectedScope: null },
  } satisfies DispatcherDeps;

  const outcome = await dispatchOnce(deps);
  assertEqual(outcome.kind, 'completed', 'dispatcher path completes the synthetic job');

  const drained = await store.drain();

  const gen = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: id });
  assertEqual(gen?.status, 'COMPLETED', 'generation reached COMPLETED through the real worker path');
  const jobAfter = await jobs.getJob(job._id);
  assertEqual(jobAfter?.status, 'COMPLETED', 'job reached COMPLETED');

  const events = await db
    .collection('generationEvents')
    .find({ generationId: id })
    .sort({ sequence: 1, _id: 1 })
    .toArray();
  assertEqual(events.map((e) => e.eventType), ['job_claimed', 'attempt_started', 'generation_completed'], 'exactly the three lifecycle events exist — no competing documents');
  assertEqual(events.map((e) => e.sequence), [1, 2, 3], 'sequences are monotonic');

  const completion = events.find((e) => e.eventType === 'generation_completed')!;
  assertEqual(completion.jobId, job._id, 'completion event carries jobId');
  const attemptId = completion.attemptId as string;
  assertEqual(typeof attemptId, 'string', 'completion event carries attemptId');
  assertEqual(attemptId.length, 36, 'attemptId is a UUID');
  assertEqual((completion.payload as Record<string, unknown>)?.['scheduleCount'], 1, 'completion payload preserves scheduleCount');
  const diagnostics = (completion.payload as Record<string, unknown>)?.['diagnostics'] as Record<string, unknown> | undefined;
  assertEqual(diagnostics?.['totalNodes'], 4242, 'worker diagnostics are merged into the completion event (single document)');
  assertEqual(typeof (completion.payload as Record<string, unknown>)?.['durationMs'], 'number', 'completion payload preserves durationMs');
  assertEqual(completion.eventKey, `${id}:generation_completed:${attemptId}`, 'completion event keyed for idempotency');

  assertEqual(drained.failures, 0, 'no event write failures');
  assertEqual(drained.duplicates, 0, 'no duplicate documents created by the run');
  assertEqual(drained.written, 3, 'three event documents written and drained before the run returns');

  // Worker completion path: the collector must have seen GENERATION_COMPLETED.
  assertEqual(collector.snapshot()?.scheduleCount, 1, 'worker emits GENERATION_COMPLETED through the wired onEvent');
  assertEqual((collector.snapshot()?.diagnostics as Record<string, unknown>)?.['totalNodes'], 4242, 'collector captured worker diagnostics');
}

// ---------------------------------------------------------------------------
// Re-dispatch does not duplicate the completion event
// ---------------------------------------------------------------------------

async function testReDispatchDoesNotDuplicate(db: Db): Promise<void> {
  const id = 'g-event-reliability-redispatch';
  const generation = await insertGeneration(db, id);
  const jobs = new MongoGenerationJobRepository(db);
  const job = await jobs.ensureJob({ generationId: id, termId: 'term-test', jobSequence: 1 });

  const makeDeps = () => {
    const store = new GenerationEventStore(db);
    const collector = new WorkerEventCollector();
    const worker = new GenerationWorker(new MongoGenerationRepository(db), fakeSolverOk, {
      generationMaxTimeMs: 5_000,
      semesterMaxTimeMs: 5_000,
      onEvent: (generationId, event, payload) => collector.capture(generationId, event, payload),
    });
    return {
      store,
      collector,
      deps: {
        jobs,
        worker,
        loadGeneration: (generationId: string) =>
          db.collection<GenerationDoc>('generationSessions').findOne({ _id: generationId }),
        loadSolverInput: async () => solverInput(id),
        parseScope: () => null,
        workerId: 'worker-redispatch-test',
        onEvent: (event: DispatcherEventLike) => {
          const merged = mergeCompletedPayload(event, collector.snapshot());
          const normalized = normalizeDispatchEvent(merged);
          if (normalized) store.append(normalized);
        },
        requestedJob: { jobId: job._id, generationId: id, expectedScope: null },
      } satisfies DispatcherDeps,
    };
  };

  const first = makeDeps();
  await dispatchOnce(first.deps);
  await first.store.drain();

  const second = makeDeps();
  await dispatchOnce(second.deps);
  await second.store.drain();

  const counts = await db
    .collection('generationEvents')
    .aggregate<{ _id: string; n: number }>([
      { $match: { generationId: id } },
      { $group: { _id: '$eventType', n: { $sum: 1 } } },
    ])
    .toArray();
  const byType = Object.fromEntries(counts.map((c) => [c._id, c.n]));
  assertEqual(byType['generation_completed'], 1, 're-dispatch does not duplicate generation_completed');
  assertEqual(byType['job_claimed'], 1, 're-dispatch of a completed job does not duplicate job_claimed');
  assertEqual(
    byType['generation_terminal_elsewhere'] ?? 0,
    0,
    'completed job is not re-claimable — no terminal_elsewhere noise',
  );
}

// ---------------------------------------------------------------------------
// Event persistence failure does not alter authoritative outcome
// ---------------------------------------------------------------------------

async function testEventFailureDoesNotCorruptLifecycle(db: Db): Promise<void> {
  const id = 'g-event-reliability-failure';
  const generation = await insertGeneration(db, id);
  const jobs = new MongoGenerationJobRepository(db);
  const job = await jobs.ensureJob({ generationId: id, termId: 'term-test', jobSequence: 1 });

  const store = new GenerationEventStore(db);
  // Fault injection: a Db wrapper whose generationEvents collection always throws
  // a permanent error. Everything else is the real database.
  const brokenCollection = {
    find: () => ({
      sort: () => ({
        limit: () => ({ project: () => ({ toArray: async () => [] }) }),
      }),
    }),
    updateOne: async () => {
      throw new Error('permanent persistence failure');
    },
  };
  const brokenDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'collection') {
        return (name: string) => (name === 'generationEvents' ? brokenCollection : target.collection(name));
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const brokenStore = new GenerationEventStore(brokenDb as Db);

  const originalError = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(String(args[0]));
  };
  const outcome = await brokenStore.appendNow({
    generationId: id,
    eventType: 'generation_completed',
    jobId: job._id,
    attemptId: 'attempt-x',
    payload: { type: 'generation_completed' },
  });
  console.error = originalError;

  assertEqual(outcome.ok, false, 'permanent event failure surfaces as failure');
  assert(logged.some((l) => l.includes('generation_event_write_failed')), 'terminal failure is logged with context');

  // The fault-only store never touched the authoritative collections: verify
  // the real generation is still exactly as it was created.
  const genAfter = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: id });
  assertEqual(genAfter?.status, generation.status, 'event failure does not alter generation status');
  assertEqual(genAfter?.generationAttemptId, null, 'event failure does not touch attempt fencing');

  // And the real path is unaffected: dispatch completes with a healthy store.
  const collector = new WorkerEventCollector();
  const worker = new GenerationWorker(new MongoGenerationRepository(db), fakeSolverOk, {
    generationMaxTimeMs: 5_000,
    semesterMaxTimeMs: 5_000,
    onEvent: (generationId, event, payload) => collector.capture(generationId, event, payload),
  });
  const deps: DispatcherDeps = {
    jobs,
    worker,
    loadGeneration: (generationId: string) =>
      db.collection<GenerationDoc>('generationSessions').findOne({ _id: generationId }),
    loadSolverInput: async () => solverInput(id),
    parseScope: () => null,
    workerId: 'worker-failure-test',
    onEvent: (event: DispatcherEventLike) => {
      const merged = mergeCompletedPayload(event, collector.snapshot());
      const normalized = normalizeDispatchEvent(merged);
      if (normalized) store.append(normalized);
    },
    requestedJob: { jobId: job._id, generationId: id, expectedScope: null },
  } satisfies DispatcherDeps;
  const outcome2 = await dispatchOnce(deps);
  assertEqual(outcome2.kind, 'completed', 'dispatcher succeeds despite earlier event-store fault');
  await store.drain();
  const genOk = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: id });
  assertEqual(genOk?.status, 'COMPLETED', 'generation is COMPLETED after a healthy run');
}

// ---------------------------------------------------------------------------
// API query behaviour against the isolated database
// ---------------------------------------------------------------------------

async function testEventsApiQuerySemantics(db: Db): Promise<void> {
  const id = 'g-event-reliability-api';
  await insertGeneration(db, id);
  const jobs = new MongoGenerationJobRepository(db);
  const job = await jobs.ensureJob({ generationId: id, termId: 'term-test', jobSequence: 1 });
  const store = new GenerationEventStore(db);
  store.append({ generationId: id, eventType: 'job_claimed', jobId: job._id, payload: { n: 1 } });
  store.append({ generationId: id, eventType: 'attempt_started', attemptId: 'a-1', payload: { n: 2 } });
  store.append({ generationId: id, eventType: 'generation_completed', attemptId: 'a-1', payload: { n: 3 } });
  await store.drain();

  const defaultQuery = buildEventsQuery({ generationId: id, sinceSequenceNumber: null, limit: null });
  assert(defaultQuery.ok, 'default query builds');
  if (defaultQuery.ok) {
    const all = await db.collection('generationEvents').find(defaultQuery.query).sort(defaultQuery.sort).limit(defaultQuery.limit).toArray();
    assertEqual(all.map((e) => e.eventType), ['job_claimed', 'attempt_started', 'generation_completed'], 'default query returns all events in order');
  }

  const zero = buildEventsQuery({ generationId: id, sinceSequenceNumber: '0', limit: null });
  if (zero.ok) {
    const events = await db.collection('generationEvents').find(zero.query).sort(zero.sort).limit(zero.limit).toArray();
    assertEqual(events.length, 3, 'sinceSequenceNumber=0 returns all events');
  } else {
    assert(false, 'since=0 builds');
  }

  const afterOne = buildEventsQuery({ generationId: id, sinceSequenceNumber: '1', limit: null });
  if (afterOne.ok) {
    const events = await db.collection('generationEvents').find(afterOne.query).sort(afterOne.sort).limit(afterOne.limit).toArray();
    assertEqual(events.map((e) => e.sequence), [2, 3], 'cursor returns strictly later events');
  } else {
    assert(false, 'since=1 builds');
  }

  const limited = buildEventsQuery({ generationId: id, sinceSequenceNumber: null, limit: '2' });
  if (limited.ok) {
    const page1 = await db.collection('generationEvents').find(limited.query).sort(limited.sort).limit(limited.limit).toArray();
    assertEqual(page1.map((e) => e.sequence), [1, 2], 'limit=2 returns the first page');
    const page2Query = buildEventsQuery({ generationId: id, sinceSequenceNumber: String(page1[page1.length - 1].sequence), limit: '2' });
    if (page2Query.ok) {
      const page2 = await db.collection('generationEvents').find(page2Query.query).sort(page2Query.sort).limit(page2Query.limit).toArray();
      assertEqual(page2.map((e) => e.sequence), [3], 'second page continues without skip/duplicate');
    } else {
      assert(false, 'page2 query builds');
    }
  } else {
    assert(false, 'limited query builds');
  }

  const bad = buildEventsQuery({ generationId: id, sinceSequenceNumber: 'nope', limit: null });
  assert(!bad.ok, 'garbage sinceSequenceNumber rejected');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log(`event-reliability test db: ${TEST_DB}`);
  assertIsolatedGenerationDbName(TEST_DB);
  const client = new MongoClient(URI, { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  const db = client.db(TEST_DB);
  await ensureGenerationIndexes(db);

  const before = await fingerprintClone(client);
  console.log(`clone fingerprint before: ${JSON.stringify(before)}`);
  try {
    await testLiveDispatcherPath(db);
    await testReDispatchDoesNotDuplicate(db);
    await testEventFailureDoesNotCorruptLifecycle(db);
    await testEventsApiQuerySemantics(db);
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
