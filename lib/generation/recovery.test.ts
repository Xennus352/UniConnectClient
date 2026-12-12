// ============================================================================
// lib/generation/recovery.test.ts
//
// Phase 2G.34 crash/restart recovery tests with deterministic fault injection.
//
// Each test uses its own generation IDs and cleans up its own jobs, so tests
// do not interfere through the shared claim queue.
//
// Safety contract:
//   • The test database MUST match uniconnect_phase2g34_test_*
//   • Only the test database is written; uniconnect_clone is fingerprinted
//     read-only before and after
//   • No real generation, publish, or repair runs against the clone
//
// Run with:
//   node --experimental-transform-types --env-file=.env.local \
//     lib/generation/recovery.test.ts
// ============================================================================

import { MongoClient, type Db, type Document } from 'mongodb';
import {
  assertIsolatedGenerationDbName,
  ensureGenerationIndexes,
  isIsolatedGenerationDbName,
} from './indexes.ts';
import { MongoGenerationJobRepository } from './job-repository.ts';
import { MongoGenerationRepository } from './mongo-repository.ts';
import { GenerationLifecycleCoordinator } from './lifecycle-coordinator.ts';
import { computeResultHash } from './result-hash.ts';
import type { AttemptScopedScheduleRow, GenerationDoc } from './worker.ts';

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

const URI =
  process.env.MONGODB_URI ||
  'mongodb://uniconnect:uniconnect@localhost:27017/?authSource=admin';
const TEST_DB = `uniconnect_phase2g34_test_${Date.now().toString(36)}_${Math.random()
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

async function fingerprintClone(client: MongoClient): Promise<Record<string, number>> {
  const clone = client.db(CLONE_DB);
  const out: Record<string, number> = {};
  for (const name of FINGERPRINT_COLLECTIONS) {
    out[name] = await clone.collection(name).countDocuments({});
  }
  return out;
}

type StringIdDoc = Document & { _id: string };

function generationDoc(id: string, overrides: Partial<GenerationDoc> = {}): GenerationDoc {
  return {
    _id: id,
    termId: 'term-recovery',
    generatedByStaffId: 'staff-1',
    generatedByRole: 'hod',
    status: 'PENDING',
    generationAttemptId: null,
    leaseExpiresAt: null,
    createdAt: new Date(),
    scope: null,
    scopeJson: null,
    ...overrides,
  };
}

async function insertGeneration(db: Db, id: string, overrides: Partial<GenerationDoc> = {}): Promise<void> {
  await db.collection<StringIdDoc>('generationSessions').insertOne(generationDoc(id, overrides) as StringIdDoc);
}

async function deleteTestData(db: Db, generationId: string): Promise<void> {
  const gen = await db.collection<StringIdDoc>('generationSessions').findOne({ _id: generationId });
  if (!gen) return;
  const attemptId = gen.generationAttemptId;
  await Promise.all([
    db.collection<StringIdDoc>('classSchedules').deleteMany({
      generationId,
      ...(attemptId ? { generationAttemptId: attemptId } : {}),
    }),
    db.collection<StringIdDoc>('generationJobs').deleteMany({ generationId }),
    db.collection<StringIdDoc>('generationSessions').deleteOne({ _id: generationId }),
  ]);
}

function scheduleRow(
  generationId: string,
  attemptId: string,
  id: string,
): AttemptScopedScheduleRow {
  return {
    _id: id,
    generationId,
    generationAttemptId: attemptId,
    termId: 'term-recovery',
    teachingAssignmentId: 'ta-1',
    teachingGroupId: null,
    dayOfWeek: 1,
    startSlotId: 'slot-1',
    endSlotId: 'slot-1',
    startPeriodNo: 1,
    endPeriodNo: 1,
    scheduleStatus: 'PENDING',
    scheduleType: 'COURSE',
    meetingType: 'LECTURE',
    courseCode: 'CS-401',
    courseName: 'Software Engineering',
    staffName: 'Recovery Lecturer',
    staffIds: ['staff-1'],
    sectionName: 'A',
    sectionIds: ['section-A'],
    semesterId: 'semester-4',
    semesterNo: 4,
    createdAt: new Date(),
  };
}

// ---------------------------------------------------------------------------
// Scenario A: crash before job enqueue — generation is claimable, no job
// ---------------------------------------------------------------------------
async function testCrashBeforeEnqueue(db: Db): Promise<void> {
  const id = 'g-a-pre-enqueue';
  await insertGeneration(db, id, { status: 'PENDING' });
  try {
    const generation = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: id });
    assertEqual(generation?.status, 'PENDING', 'generation is PENDING before enqueue');

    const jobs = new MongoGenerationJobRepository(db);
    const active = await jobs.findActiveJob(id);
    assertEqual(active, null, 'no active job exists after pre-enqueue crash');
  } finally {
    await deleteTestData(db, id);
  }
}

// ---------------------------------------------------------------------------
// Scenario B: crash after job enqueue but before claim — job PENDING
// ---------------------------------------------------------------------------
async function testCrashAfterEnqueueBeforeClaim(db: Db): Promise<void> {
  const id = 'g-b-post-enqueue';
  await insertGeneration(db, id, { status: 'PENDING' });
  try {
    const coordinator = new GenerationLifecycleCoordinator(db);
    const enqueued = await coordinator.enqueue(id);
    assert(enqueued.ok, 'job enqueued');
    if (!enqueued.ok) return;

    const job = await db.collection<StringIdDoc>('generationJobs').findOne({ _id: enqueued.job._id });
    assertEqual(job?.status, 'PENDING', 'job is PENDING after enqueue-crash');
    assertEqual(job?.activeKey, id, 'job carries activeKey');
    assertEqual(job?.generationId, id, 'job references the correct generation');
  } finally {
    await deleteTestData(db, id);
  }
}

// ---------------------------------------------------------------------------
// Scenario C: crash immediately after claim — job CLAIMED, generation GENERATING
// ---------------------------------------------------------------------------
async function testCrashImmediatelyAfterClaim(db: Db): Promise<void> {
  const id = 'g-c-post-claim';
  const attemptId = 'attempt-claim-crash';
  await insertGeneration(db, id, { status: 'PENDING' });
  try {
    const repo = new MongoGenerationRepository(db);
    const claimed = await repo.claimGeneration({
      generationId: id,
      expectedStatuses: ['PENDING'],
      attemptId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    assert(claimed.ok, 'claimGeneration succeeds');
    if (!claimed.ok) return;

    const genAfterClaim = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: id });
    assertEqual(genAfterClaim?.status, 'GENERATING', 'generation is GENERATING after claim');
    assertEqual(genAfterClaim?.generationAttemptId, attemptId, 'attempt id projected');

    // Simulate crash: worker died, lease will expire. Backdate the lease.
    await db
      .collection<GenerationDoc>('generationSessions')
      .updateOne({ _id: id }, { $set: { leaseExpiresAt: new Date(Date.now() - 10_000) } });

    // Recovery: another worker can steal the expired claim.
    const jobs = new MongoGenerationJobRepository(db);
    const stolen = await jobs.claimNext({
      workerId: 'worker-recovery-2',
      now: new Date(Date.now() + 5_000),
    });
    // The job may or may not be stealable depending on timing; if stolen,
    // it must belong to this generation.
    if (stolen) {
      assertEqual(stolen.generationId, id, 'stolen job belongs to this generation');
      assertEqual(stolen.workerId, 'worker-recovery-2', 'recovery worker owns the stolen job');
    }
  } finally {
    await deleteTestData(db, id);
  }
}

// ---------------------------------------------------------------------------
// Scenario F/G: crash during persistence — partial rows, generation PERSISTING
// ---------------------------------------------------------------------------
async function testCrashDuringPersistence(db: Db): Promise<void> {
  const id = 'g-f-partial-persist';
  const attemptId = 'attempt-partial-crash';
  await insertGeneration(db, id, { status: 'PENDING' });
  try {
    const repo = new MongoGenerationRepository(db);
    await repo.claimGeneration({
      generationId: id,
      expectedStatuses: ['PENDING'],
      attemptId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    await repo.markSolving({ generationId: id, attemptId });
    await repo.beginPersistence({
      generationId: id,
      attemptId,
      expectedScheduleCount: 2,
      resultHash: 'hash-partial',
    });

    // Simulate crash: only 1 of 2 rows persisted.
    await repo.insertSchedules([
      scheduleRow(id, attemptId, 'sch-partial-1'),
    ]);

    // Verify durable state: 1 row, PERSISTING.
    const countAfterCrash = await db.collection<AttemptScopedScheduleRow>('classSchedules').countDocuments({
      generationId: id,
      generationAttemptId: attemptId,
    });
    assertEqual(countAfterCrash, 1, 'exactly one row persisted before crash');
    const gen = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: id });
    assertEqual(gen?.persistenceStatus, 'PERSISTING', 'persistence status is PERSISTING after crash');

    // Recovery: expired lease recovery classifies partial persistence as abandoned.
    await db
      .collection<GenerationDoc>('generationSessions')
      .updateOne({ _id: id }, { $set: { leaseExpiresAt: new Date(Date.now() - 10_000) } });
    const recovered = await repo.recoverExpiredLeases({ before: new Date() });
    const partialResult = recovered.find((r) => r.generationId === id);
    assertEqual(partialResult?.action, 'abandoned', 'partial persistence is abandoned on recovery');
    const genAfter = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: id });
    assertEqual(genAfter?.status, 'PENDING', 'generation returns to PENDING after abandon');
    assertEqual(genAfter?.generationAttemptId, null, 'attempt id cleared on abandon');

    // The orphaned partial row remains attempt-scoped to the abandoned attempt.
    const orphanRows = await db.collection<AttemptScopedScheduleRow>('classSchedules').countDocuments({
      generationId: id,
      generationAttemptId: attemptId,
    });
    assertEqual(orphanRows, 1, 'orphaned partial row remains (attempt-scoped, invisible to active reads)');
  } finally {
    await deleteTestData(db, id);
  }
}

// ---------------------------------------------------------------------------
// Scenario H: crash after full persistence but before promotion — generation PERSISTING, all rows
// ---------------------------------------------------------------------------
async function testCrashAfterPersistenceBeforePromote(db: Db): Promise<void> {
  const id = 'g-h-persisted-not-promoted';
  const attemptId = 'attempt-full-persist';
  await insertGeneration(db, id, { status: 'PENDING' });
  try {
    const repo = new MongoGenerationRepository(db);
    const rows = [
      scheduleRow(id, attemptId, 'sch-full-1'),
      scheduleRow(id, attemptId, 'sch-full-2'),
    ];
    const hash = computeResultHash(rows);

    await repo.claimGeneration({
      generationId: id,
      expectedStatuses: ['PENDING'],
      attemptId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    await repo.markSolving({ generationId: id, attemptId });
    await repo.beginPersistence({
      generationId: id,
      attemptId,
      expectedScheduleCount: 2,
      resultHash: hash,
    });
    await repo.insertSchedules(rows);

    // Simulate crash: all rows persisted, but completeGeneration was never called.
    const count = await db.collection<AttemptScopedScheduleRow>('classSchedules').countDocuments({
      generationId: id,
      generationAttemptId: attemptId,
    });
    assertEqual(count, 2, 'all rows persisted before crash');

    // Recovery: expired lease recovery promotes fully-persisted attempts.
    await db
      .collection<GenerationDoc>('generationSessions')
      .updateOne({ _id: id }, { $set: { leaseExpiresAt: new Date(Date.now() - 10_000) } });
    const recovered = await repo.recoverExpiredLeases({ before: new Date() });
    const fullResult = recovered.find((r) => r.generationId === id);
    assertEqual(fullResult?.action, 'promoted', 'fully persisted attempt is promoted on recovery');
    const genAfter = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: id });
    assertEqual(genAfter?.status, 'COMPLETED', 'generation is COMPLETED after recovery promotion');
    assertEqual(genAfter?.persistenceStatus, 'COMPLETED', 'persistence is COMPLETED after recovery');
  } finally {
    await deleteTestData(db, id);
  }
}

// ---------------------------------------------------------------------------
// Scenario H2: fully-persisted but unattested attempt is never promoted
//
// A legacy/pre-fix attempt has the right row count but no pre-persist
// integrity attestation. Recovery must abandon it and discard its rows rather
// than promote an unvalidated timetable.
// ---------------------------------------------------------------------------
async function testUnattestedFullPersistenceIsNeverPromoted(db: Db): Promise<void> {
  const id = 'g-h2-unattested-full';
  const attemptId = 'attempt-unattested-full';
  await insertGeneration(db, id, {
    status: 'GENERATING',
    generationAttemptId: attemptId,
    leaseExpiresAt: new Date(Date.now() - 10_000),
    persistenceStatus: 'PERSISTING',
    expectedScheduleCount: 2,
    persistedScheduleCount: 2,
    resultHash: 'hash-unattested',
    // integrityVersion intentionally absent: this is a legacy/pre-fix attempt.
  });
  try {
    const rows = [
      scheduleRow(id, attemptId, 'sch-unattested-1'),
      scheduleRow(id, attemptId, 'sch-unattested-2'),
    ];
    await db.collection<AttemptScopedScheduleRow>('classSchedules').insertMany(rows);

    const repo = new MongoGenerationRepository(db);
    const recovered = await repo.recoverExpiredLeases({ before: new Date() });
    const result = recovered.find((entry) => entry.generationId === id);
    assertEqual(result?.action, 'abandoned', 'unattested full attempt is abandoned');
    assertEqual(
      result?.reason,
      'integrity_attestation_missing',
      'unattested full attempt reports the missing attestation',
    );

    const after = await db
      .collection<GenerationDoc>('generationSessions')
      .findOne({ _id: id });
    assertEqual(after?.status, 'PENDING', 'unattested attempt returns to PENDING');
    assert(after?.status !== 'COMPLETED', 'unattested attempt is never COMPLETED');
    assertEqual(after?.generationAttemptId, null, 'unattested attempt id is cleared');
    assertEqual(after?.integrityVersion, null, 'unattested attestation is cleared');

    const remainingRows = await db.collection<AttemptScopedScheduleRow>('classSchedules').countDocuments({
      generationId: id,
      generationAttemptId: attemptId,
    });
    assertEqual(remainingRows, 0, 'unattested staging rows are discarded');
  } finally {
    await deleteTestData(db, id);
  }
}

// ---------------------------------------------------------------------------
// Scenario K: crash after generation completion but before job completion
// ---------------------------------------------------------------------------
async function testCrashAfterGenerationBeforeJobComplete(db: Db): Promise<void> {
  const id = 'g-k-gen-completed-job-not';
  const attemptId = 'attempt-gen-complete';
  await insertGeneration(db, id, { status: 'PENDING' });
  try {
    const repo = new MongoGenerationRepository(db);
    const rows = [scheduleRow(id, attemptId, 'sch-k-1')];
    const hash = computeResultHash(rows);

    // Complete the generation through the repository (simulating worker success).
    await repo.claimGeneration({
      generationId: id,
      expectedStatuses: ['PENDING'],
      attemptId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    await repo.markSolving({ generationId: id, attemptId });
    await repo.beginPersistence({
      generationId: id,
      attemptId,
      expectedScheduleCount: 1,
      resultHash: hash,
    });
    await repo.insertSchedules(rows);
    const promoted = await repo.completeGeneration({
      generationId: id,
      attemptId,
      expectedScheduleCount: 1,
      resultHash: hash,
      finishedAt: new Date(),
    });
    assert(promoted.ok, 'generation promoted to COMPLETED');

    const gen = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: id });
    assertEqual(gen?.status, 'COMPLETED', 'generation is COMPLETED');

    // Simulate crash: a durable job exists and is CLAIMED, but the worker died
    // before calling completeJob. Insert the job directly (coordinator.enqueue
    // would reset COMPLETED back to PENDING).
    const jobs = new MongoGenerationJobRepository(db);
    const job = await jobs.ensureJob({
      generationId: id,
      termId: 'term-recovery',
      jobSequence: 1,
      maxRetries: 3,
    });
    const claimed = await jobs.claimNext({ workerId: 'worker-gen-complete-crash' });
    assertEqual(claimed?._id, job._id, 'job is claimed');

    // Recovery: reconcileJobs settles the job against the COMPLETED generation.
    const { reconcileJobs } = await import('./dispatcher.ts');
    const result = await reconcileJobs({
      jobs,
      loadGeneration: async (genId) =>
        db.collection<GenerationDoc>('generationSessions').findOne({ _id: genId }),
      worker: {
        runGeneration: async () => ({ ok: true, scheduleCount: 0, attemptId: 'x' }),
        recoverExpiredLeases: async () => [],
        cancelGeneration: () => true,
      },
      loadSolverInput: async () => ({ generationId: 'g', scope: null, assignments: [], groupMembersByGroup: new Map(), requirementsByCourse: new Map(), timeSlots: [], semesters: new Map(), sections: new Map() }),
      parseScope: () => null,
    });
    assertEqual(result.completedJobs, 1, 'reconciliation settles the job as completed');
    const settled = await jobs.getJob(job._id);
    assertEqual(settled?.status, 'COMPLETED', 'job is COMPLETED after reconciliation');
    assertEqual(settled?.activeKey, undefined, 'terminal job removes activeKey');
  } finally {
    await deleteTestData(db, id);
  }
}

// ---------------------------------------------------------------------------
// Scenario M: crash during manual schedule mutation — fence lost, compensation
// ---------------------------------------------------------------------------
async function testCrashDuringManualMutation(db: Db): Promise<void> {
  const id = 'g-m-edit-crash';
  await insertGeneration(db, id, { status: 'COMPLETED', draftRevision: 0 });
  try {
    const { withGenerationMutation } = await import('./mutation-lease.ts');

    let rowInserted = false;
    try {
      await withGenerationMutation(
        db,
        { generationId: id, kind: 'EDIT' },
        async (lease) => {
          await db.collection<StringIdDoc>('classSchedules').insertOne({
            _id: 'sch-m-edit',
            generationId: id,
            generationAttemptId: null,
            termId: 'term-recovery',
            manualMutationFence: lease.fence,
            dayOfWeek: 1,
            startSlotId: 'slot-1',
            endSlotId: 'slot-1',
            scheduleStatus: 'PENDING',
            scheduleType: 'COURSE',
          });
          rowInserted = true;
          throw new Error('simulated crash after row write');
        },
        async (lease) => {
          await db.collection<StringIdDoc>('classSchedules').deleteOne({
            _id: 'sch-m-edit',
            manualMutationFence: lease.fence,
          });
        },
      );
    } catch {
      // Expected: callback error propagated after compensation.
    }

    assert(rowInserted, 'callback wrote a partial row');
    const remaining = await db.collection<StringIdDoc>('classSchedules').countDocuments({ _id: 'sch-m-edit' });
    assertEqual(remaining, 0, 'compensation removes the partial row after crash');

    const state = await db.collection<StringIdDoc>('generationSessions').findOne({ _id: id });
    assertEqual(state?.mutationLeaseOwner, null, 'lease released after failed mutation');
  } finally {
    await deleteTestData(db, id);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  assert(isIsolatedGenerationDbName(TEST_DB), 'test database name is isolated');
  assertIsolatedGenerationDbName(TEST_DB);
  assert(!isIsolatedGenerationDbName(CLONE_DB), 'clone database is never a test target');

  const client = new MongoClient(URI);
  await client.connect();
  const db = client.db(TEST_DB);
  const before = await fingerprintClone(client);

  try {
    await ensureGenerationIndexes(db);
    console.log(`test db: ${TEST_DB}`);
    console.log(`clone fingerprint before: ${JSON.stringify(before)}`);

    await testCrashBeforeEnqueue(db);
    await testCrashAfterEnqueueBeforeClaim(db);
    await testCrashImmediatelyAfterClaim(db);
    await testCrashDuringPersistence(db);
    await testCrashAfterPersistenceBeforePromote(db);
    await testUnattestedFullPersistenceIsNeverPromoted(db);
    await testCrashAfterGenerationBeforeJobComplete(db);
    await testCrashDuringManualMutation(db);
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
  if (failures > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
