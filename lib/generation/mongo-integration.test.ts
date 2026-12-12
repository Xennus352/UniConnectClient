// lib/generation/mongo-integration.test.ts
//
// Isolated-database integration tests for the Phase 2G.32 persistence,
// scheduling, job, coordinator, and publish protocols.
//
// Safety contract:
//   • the test database MUST match uniconnect_phase2g32_test_*
//   • only testDb is written; uniconnect_clone is opened read-only solely to
//     fingerprint key collection counts before and after the run
//   • no solver, dispatcher loop, real generation, seed, migration, or repair
//     script runs against the clone
//
// Run with:
//   node --experimental-transform-types lib/generation/mongo-integration.test.ts

import { MongoClient, type Db } from 'mongodb';
import {
  assertIsolatedGenerationDbName,
  ensureGenerationIndexes,
  isIsolatedGenerationDbName,
} from './indexes.ts';
import { MongoGenerationJobRepository } from './job-repository.ts';
import { MongoGenerationRepository } from './mongo-repository.ts';
import { GenerationLifecycleCoordinator } from './lifecycle-coordinator.ts';
import { publishGeneration } from './publish-service.ts';
import { computeResultHash } from './result-hash.ts';
import { scheduleFilterForGeneration } from './read-scope.ts';
import type { AttemptScopedScheduleRow, GenerationDoc } from './worker.ts';
import type { CourseMeetingRequirementRef, SectionRef, StaffRef, TimeSlotRef } from '../timetable/solver.ts';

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
const TEST_DB = `uniconnect_phase2g32_test_${Date.now().toString(36)}_${Math.random()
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

function now(): Date {
  return new Date();
}

const testActor = { actorUserId: 'test-user-system', actorName: 'Test System Admin', actorRole: 'admin' };

type DocumentWithStringId = import('mongodb').Document & { _id: string };

function generationDoc(overrides: Partial<GenerationDoc> = {}): GenerationDoc {
  return {
    _id: `g-${Math.random().toString(36).slice(2, 10)}`,
    termId: 'term-test',
    generatedByStaffId: 'staff-1',
    generatedByRole: 'hod',
    status: 'PENDING',
    generationAttemptId: null,
    leaseExpiresAt: null,
    createdAt: now(),
    scope: null,
    scopeJson: null,
    ...overrides,
  };
}

async function insertGeneration(db: Db, overrides: Partial<GenerationDoc> = {}): Promise<GenerationDoc> {
  const doc = generationDoc(overrides);
  await db.collection<GenerationDoc>('generationSessions').insertOne(doc);
  return doc;
}

async function testIndexes(db: Db): Promise<void> {
  const results = await ensureGenerationIndexes(db);
  assert(results.length >= 8, 'index helper creates the expected index set');
  const jobsIndexes = await db.collection('generationJobs').indexes();
  const names = jobsIndexes.map((index) => index.name);
  assert(names.includes('generationJobs_status_availableAt'), 'job availability index exists');
  assert(names.includes('generationJobs_generation_sequence'), 'job sequence index exists');
  const activeJobIndex = jobsIndexes.find(
    (index) => index.name === 'generationJobs_activeKey_unique',
  );
  assert(!!activeJobIndex, 'active job uniqueness index exists');
  assert(activeJobIndex?.unique === true, 'active job uniqueness index is unique');
  assert(
    (activeJobIndex?.partialFilterExpression as { activeKey?: { $exists?: boolean } } | undefined)
      ?.activeKey?.$exists === true,
    'active job uniqueness index is partial on activeKey',
  );
  const scheduleIndexes = await db.collection('classSchedules').indexes();
  assert(
    scheduleIndexes.some((index) => index.name === 'classSchedules_generation_attempt'),
    'attempt-scoped schedule index exists',
  );
  const lockIndexes = await db.collection('timetableLocks').indexes();
  assert(
    lockIndexes.some((index) => index.name === 'timetableLocks_expiresAt_ttl'),
    'stale publish lock TTL exists',
  );
}

async function testJobRepository(db: Db): Promise<void> {
  const jobs = new MongoGenerationJobRepository(db);
  const job = await jobs.ensureJob({
    generationId: 'g-job-1',
    termId: 'term-test',
    jobSequence: 1,
    maxRetries: 1,
  });
  assertEqual(job.status, 'PENDING', 'new job is PENDING');

  const claimed = await jobs.claimNext({ workerId: 'w1' });
  assertEqual(claimed?._id, job._id, 'job is claimed');
  assertEqual(claimed?.status, 'CLAIMED', 'claim transitions to CLAIMED');
  assertEqual(claimed?.retryCount, 1, 'claim consumes one retry');

  const running = await jobs.markRunning({
    jobId: job._id,
    workerId: 'w1',
    generationAttemptId: 'attempt-job-1',
  });
  assertEqual(running.ok, true, 'claimed job can start running');

  const staleComplete = await jobs.completeJob({ jobId: job._id, workerId: 'w2' });
  assertEqual(staleComplete.ok, false, 'non-owner cannot complete a job');

  const completed = await jobs.completeJob({ jobId: job._id, workerId: 'w1' });
  assertEqual(completed.ok, true, 'owner completes the job');
  const idempotent = await jobs.completeJob({ jobId: job._id, workerId: 'w1' });
  assertEqual(idempotent.ok && idempotent.idempotent, true, 'completion is idempotent');

  const dead = await jobs.ensureJob({
    generationId: 'g-job-2',
    termId: 'term-test',
    jobSequence: 1,
    maxRetries: 1,
  });
  await jobs.claimNext({ workerId: 'w1' });
  const deadResult = await jobs.failJob({
    jobId: dead._id,
    workerId: 'w1',
    error: 'poison',
    retryable: true,
  });
  assertEqual(deadResult.ok && deadResult.status, 'DEAD_LETTER', 'exhausted retry becomes DEAD_LETTER');

  const stolen = await jobs.ensureJob({
    generationId: 'g-job-3',
    termId: 'term-test',
    jobSequence: 1,
    maxRetries: 3,
  });
  await jobs.claimNext({ workerId: 'w1', now: new Date() });
  const stolenClaim = await jobs.claimNext({
    workerId: 'w2',
    now: new Date(Date.now() + 120_000),
  });
  assertEqual(stolenClaim?._id, stolen._id, 'expired job lease is stolen');
  const oldOwner = await jobs.renewLease({ jobId: stolen._id, workerId: 'w1' });
  assertEqual(oldOwner.ok, false, 'old owner cannot renew a stolen lease');
}

async function testCoordinator(db: Db): Promise<void> {
  const coordinator = new GenerationLifecycleCoordinator(db);
  const pending = await insertGeneration(db, { _id: 'g-coord-pending' });
  const first = await coordinator.enqueue(pending._id);
  assertEqual(first.ok, true, 'PENDING generation enqueues');
  if (first.ok) {
    assertEqual(first.reused, false, 'first enqueue creates a job');
    assertEqual(first.job.status, 'PENDING', 'job starts PENDING');
  }

  const second = await coordinator.enqueue(pending._id);
  assertEqual(second.ok && second.reused, true, 'repeat enqueue reuses the active job');

  const completed = await insertGeneration(db, {
    _id: 'g-coord-completed',
    status: 'COMPLETED',
    generationAttemptId: 'attempt-old',
    persistenceStatus: 'COMPLETED',
  });
  const regen = await coordinator.enqueue(completed._id);
  assertEqual(regen.ok, true, 'COMPLETED draft can be regenerated');
  if (regen.ok) {
    assertEqual(regen.generation.status, 'PENDING', 'regeneration demotes COMPLETED to PENDING');
    assertEqual(regen.job.jobSequence, 1, 'regeneration creates the next job');
  }

  const published = await insertGeneration(db, { _id: 'g-coord-published', status: 'PUBLISHED' });
  const refused = await coordinator.enqueue(published._id);
  assertEqual(refused.ok, true, 'PUBLISHED generation enqueues for an in-place re-solve');
  if (refused.ok) {
    assertEqual(refused.generation.status, 'PUBLISHED', 're-solve does not demote PUBLISHED to PENDING');
    assertEqual(refused.reused, false, 'first re-solve creates a job');
  }
}

async function testRepositoryFencing(db: Db): Promise<void> {
  const repo = new MongoGenerationRepository(db);
  const schedules = db.collection<AttemptScopedScheduleRow>('classSchedules');

  // Claim is exclusive.
  const g1 = await insertGeneration(db, { _id: 'g-fence-1' });
  const claimed = await repo.claimGeneration({
    generationId: g1._id,
    expectedStatuses: ['PENDING'],
    attemptId: 'attempt-a',
    leaseExpiresAt: new Date(Date.now() + 60_000),
  });
  assertEqual(claimed.ok, true, 'PENDING generation is claimed');
  const secondClaim = await repo.claimGeneration({
    generationId: g1._id,
    expectedStatuses: ['PENDING'],
    attemptId: 'attempt-b',
    leaseExpiresAt: new Date(Date.now() + 60_000),
  });
  assertEqual(secondClaim.ok, false, 'second claim is rejected');

  // A write from a replaced attempt is fenced out.
  const solving = await repo.markSolving({ generationId: g1._id, attemptId: 'attempt-a' });
  assertEqual(solving.ok, true, 'owner moves to SOLVING');
  const begun = await repo.beginPersistence({
    generationId: g1._id,
    attemptId: 'attempt-a',
    expectedScheduleCount: 1,
    resultHash: 'hash-a',
  });
  assertEqual(begun.ok, true, 'owner begins persistence');
  await db
    .collection<GenerationDoc>('generationSessions')
    .updateOne({ _id: g1._id }, { $set: { status: 'FAILED' } });
  const fenced = await repo.insertSchedules([
    scheduleRow(g1._id, 'attempt-a', 'sch-fenced', 'course-1', 'ta-1', 'section-A'),
  ]);
  assertEqual(fenced.ok, false, 'write after status change is fenced');
  if (!fenced.ok) assertEqual(fenced.reason, 'stale_worker', 'fence reason is stale_worker');

  // Completion is exact-count and attempt fenced.
  const g2 = await insertGeneration(db, { _id: 'g-fence-2' });
  await repo.claimGeneration({
    generationId: g2._id,
    expectedStatuses: ['PENDING'],
    attemptId: 'attempt-c',
    leaseExpiresAt: new Date(Date.now() + 60_000),
  });
  await repo.markSolving({ generationId: g2._id, attemptId: 'attempt-c' });
  const rows2 = [
    scheduleRow(g2._id, 'attempt-c', 'sch-2a', 'course-1', 'ta-1', 'section-A'),
    scheduleRow(g2._id, 'attempt-c', 'sch-2b', 'course-1', 'ta-1', 'section-A', 2),
  ];
  const hash2 = computeResultHash(rows2);
  await repo.beginPersistence({
    generationId: g2._id,
    attemptId: 'attempt-c',
    expectedScheduleCount: 2,
    resultHash: hash2,
  });
  await repo.insertSchedules(rows2);
  const wrongCount = await repo.completeGeneration({
    generationId: g2._id,
    attemptId: 'attempt-c',
    expectedScheduleCount: 3,
    resultHash: hash2,
    finishedAt: new Date(),
  });
  assertEqual(wrongCount.ok, false, 'completion refuses an inexact count');
  const promoted = await repo.completeGeneration({
    generationId: g2._id,
    attemptId: 'attempt-c',
    expectedScheduleCount: 2,
    resultHash: hash2,
    finishedAt: new Date(),
  });
  assertEqual(promoted.ok, true, 'exact completion promotes');
  const stalePromote = await repo.completeGeneration({
    generationId: g2._id,
    attemptId: 'attempt-b',
    expectedScheduleCount: 2,
    resultHash: hash2,
    finishedAt: new Date(),
  });
  assertEqual(stalePromote.ok, false, 'stale attempt cannot promote');

  // Partial persistence recovery abandons; full persistence recovery promotes.
  const partial = await insertGeneration(db, { _id: 'g-recover-partial' });
  await repo.claimGeneration({
    generationId: partial._id,
    expectedStatuses: ['PENDING'],
    attemptId: 'attempt-partial',
    leaseExpiresAt: new Date(Date.now() + 60_000),
  });
  await repo.beginPersistence({
    generationId: partial._id,
    attemptId: 'attempt-partial',
    expectedScheduleCount: 2,
    resultHash: 'hash-partial',
  });
  await repo.insertSchedules([
    scheduleRow(partial._id, 'attempt-partial', 'sch-p1', 'course-1', 'ta-1', 'section-A'),
  ]);
  await db
    .collection<GenerationDoc>('generationSessions')
    .updateOne({ _id: partial._id }, { $set: { leaseExpiresAt: new Date(Date.now() - 1_000) } });
  const recoveredPartial = await repo.recoverExpiredLeases({ before: new Date() });
  const partialResult = recoveredPartial.find((r) => r.generationId === partial._id);
  assertEqual(partialResult?.action, 'abandoned', 'partial persistence is abandoned');
  const partialAfter = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: partial._id });
  assertEqual(partialAfter?.status, 'PENDING', 'abandoned attempt returns to PENDING');
  assertEqual(partialAfter?.generationAttemptId, null, 'abandoned attempt id is cleared');

  const full = await insertGeneration(db, { _id: 'g-recover-full' });
  await repo.claimGeneration({
    generationId: full._id,
    expectedStatuses: ['PENDING'],
    attemptId: 'attempt-full',
    leaseExpiresAt: new Date(Date.now() + 60_000),
  });
  const fullRows = [
    scheduleRow(full._id, 'attempt-full', 'sch-f1', 'course-1', 'ta-1', 'section-A'),
  ];
  const fullHash = computeResultHash(fullRows);
  await repo.beginPersistence({
    generationId: full._id,
    attemptId: 'attempt-full',
    expectedScheduleCount: 1,
    resultHash: fullHash,
  });
  await repo.insertSchedules(fullRows);
  await db
    .collection<GenerationDoc>('generationSessions')
    .updateOne({ _id: full._id }, { $set: { leaseExpiresAt: new Date(Date.now() - 1_000) } });
  const recoveredFull = await repo.recoverExpiredLeases({ before: new Date() });
  const fullResult = recoveredFull.find((r) => r.generationId === full._id);
  assertEqual(fullResult?.action, 'promoted', 'fully persisted attempt is promoted');
  const fullAfter = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: full._id });
  assertEqual(fullAfter?.status, 'COMPLETED', 'recovered generation is COMPLETED');
  assertEqual(fullAfter?.persistenceStatus, 'COMPLETED', 'recovered persistence is COMPLETED');

  assert((await schedules.countDocuments({ generationId: 'g-fence-1' })) === 0, 'fenced write inserted nothing');
}

async function testRepublish(db: Db): Promise<void> {
  const repo = new MongoGenerationRepository(db);
  const coordinator = new GenerationLifecycleCoordinator(db);

  const publishedAt = new Date('2026-10-01T00:00:00Z');
  await insertGeneration(db, {
    _id: 'g-republish-1',
    status: 'PUBLISHED',
    generationAttemptId: 'attempt-pub-1',
    persistenceStatus: 'COMPLETED',
    publishedAt,
    finishedAt: publishedAt,
    persistedScheduleCount: 1,
  });
  await db.collection('classSchedules').insertOne(
    scheduleRow('g-republish-1', 'attempt-pub-1', 'sch-republish-old', 'course-1', 'ta-1', 'section-A'),
  );

  // Readers see the published attempt before the re-solve.
  const before = await db
    .collection('classSchedules')
    .find(scheduleFilterForGeneration({ _id: 'g-republish-1', status: 'PUBLISHED', generationAttemptId: 'attempt-pub-1' }))
    .toArray();
  assertEqual(before.length, 1, 'published attempt is readable');

  // 1. Coordinator enqueues a re-solve; the live timetable stays published.
  const enqueued = await coordinator.enqueue('g-republish-1');
  assertEqual(enqueued.ok, true, 'PUBLISHED generation enqueues for in-place re-solve');
  if (enqueued.ok) {
    assertEqual(enqueued.generation.status, 'PUBLISHED', 're-solve keeps PUBLISHED until the worker claims it');
  }

  // 2. Worker claim captures the republish context atomically.
  const claimed = await repo.claimGeneration({
    generationId: 'g-republish-1',
    expectedStatuses: ['PENDING', 'FAILED', 'PUBLISHED'],
    attemptId: 'attempt-resolve-1',
    leaseExpiresAt: new Date(Date.now() + 60_000),
  });
  assertEqual(claimed.ok, true, 'published generation can be claimed for re-solve');
  const claimedDoc = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: 'g-republish-1' });
  assertEqual(claimedDoc?.republishPreviousAttemptId, 'attempt-pub-1', 'republish context captures the previous attempt');
  assertEqual(claimedDoc?.generationAttemptId, 'attempt-resolve-1', 'new attempt is active');
  assertEqual(claimedDoc?.status, 'GENERATING', 're-solve flips to GENERATING');

  // Readers keep serving the previous attempt while the re-solve is running.
  const filter = scheduleFilterForGeneration(claimedDoc as GenerationDoc);
  assertEqual(filter.generationAttemptId, 'attempt-pub-1', 'resolving generation serves the previous attempt');
  const live = await db.collection('classSchedules').find(filter).toArray();
  assertEqual(live.length, 1, 'old published rows remain visible during re-solve');

  // 3. Failure path: the live timetable comes back untouched.
  await repo.markSolving({ generationId: 'g-republish-1', attemptId: 'attempt-resolve-1' });
  await repo.failGeneration({
    generationId: 'g-republish-1',
    attemptId: 'attempt-resolve-1',
    failureReport: 'solver exploded',
    finishedAt: new Date(),
  });
  const afterFail = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: 'g-republish-1' });
  assertEqual(afterFail?.status, 'PUBLISHED', 'failed re-solve restores PUBLISHED');
  assertEqual(afterFail?.generationAttemptId, 'attempt-pub-1', 'failed re-solve restores the previous attempt');
  assertEqual(afterFail?.republishPreviousAttemptId, null, 'republish context is cleared on restore');

  // 4. Happy path: restore allows a fresh claim; promotion flips atomically.
  const claimed2 = await repo.claimGeneration({
    generationId: 'g-republish-1',
    expectedStatuses: ['PENDING', 'FAILED', 'PUBLISHED'],
    attemptId: 'attempt-resolve-2',
    leaseExpiresAt: new Date(Date.now() + 60_000),
  });
  assertEqual(claimed2.ok, true, 'published generation can be claimed again after restore');
  await repo.markSolving({ generationId: 'g-republish-1', attemptId: 'attempt-resolve-2' });
  const rows = [scheduleRow('g-republish-1', 'attempt-resolve-2', 'sch-republish-new', 'course-1', 'ta-1', 'section-A')];
  const hash = computeResultHash(rows);
  await repo.beginPersistence({
    generationId: 'g-republish-1',
    attemptId: 'attempt-resolve-2',
    expectedScheduleCount: 1,
    resultHash: hash,
  });
  await repo.insertSchedules(rows);
  const promoted = await repo.completeGeneration({
    generationId: 'g-republish-1',
    attemptId: 'attempt-resolve-2',
    expectedScheduleCount: 1,
    resultHash: hash,
    finishedAt: new Date(),
  });
  assertEqual(promoted.ok, true, 're-solve promotes');
  const afterPromote = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: 'g-republish-1' });
  assertEqual(afterPromote?.status, 'PUBLISHED', 'promotion keeps PUBLISHED');
  assertEqual(afterPromote?.generationAttemptId, 'attempt-resolve-2', 'promotion flips to the new attempt');
  assertEqual(new Date(afterPromote?.publishedAt as Date | string).toISOString(), publishedAt.toISOString(), 'publishedAt is preserved across re-solve');
  assertEqual(afterPromote?.republishPreviousAttemptId, null, 'republish context is cleared on promotion');

  // 5. Crash recovery: an expired lease with a republish context restores PUBLISHED.
  await insertGeneration(db, {
    _id: 'g-republish-crash',
    status: 'GENERATING',
    generationAttemptId: 'attempt-crash-new',
    republishPreviousAttemptId: 'attempt-pub-2',
    republishPreviousPublishedAt: publishedAt,
    persistenceStatus: 'CLAIMED',
    leaseExpiresAt: new Date(Date.now() - 10_000),
    publishedAt,
  });
  await db.collection('classSchedules').insertOne(
    scheduleRow('g-republish-crash', 'attempt-crash-new', 'sch-crash-partial', 'course-1', 'ta-1', 'section-A'),
  );
  const recovered = await repo.recoverExpiredLeases({ before: new Date() });
  const rec = recovered.find((r) => r.generationId === 'g-republish-crash');
  assertEqual(rec?.action, 'abandoned', 'crashed re-solve is abandoned');
  const afterCrash = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: 'g-republish-crash' });
  assertEqual(afterCrash?.status, 'PUBLISHED', 'recovery restores PUBLISHED');
  assertEqual(afterCrash?.generationAttemptId, 'attempt-pub-2', 'recovery restores the previous attempt');
  assertEqual(new Date(afterCrash?.publishedAt as Date | string).toISOString(), publishedAt.toISOString(), 'publishedAt survives recovery');
}

async function testSwap(db: Db): Promise<void> {
  const { swapSchedules } = await import('./swap-service.ts');
  const slots = new Map<string, { periodNo: number; startTime: string; endTime: string }>();
  for (let p = 1; p <= 6; p++) {
    slots.set(`slot-${p}`, { periodNo: p, startTime: `${8 + p}:00`, endTime: `${9 + p}:00` });
  }

  // Published generation, one active attempt; other rows stay out of scope.
  await insertGeneration(db, {
    _id: 'g-swap-1',
    status: 'PUBLISHED',
    generationAttemptId: 'attempt-s1',
    publishedAt: new Date('2026-10-01T00:00:00Z'),
    finishedAt: new Date('2026-10-01T00:00:00Z'),
    persistenceStatus: 'COMPLETED',
  });
  await insertGeneration(db, { _id: 'g-swap-pending', status: 'PENDING', generationAttemptId: null });

  // Case A: plain move into a free cell (day 3, period 5).
  await db.collection('classSchedules').insertOne(
    scheduleRow('g-swap-1', 'attempt-s1', 'sch-move-a', 'course-1', 'ta-1', 'section-A', 1, 1),
  );
  const moved = await swapSchedules({ db, generationId: 'g-swap-1', scheduleId: 'sch-move-a', targetDay: 3, targetPeriod: 5, force: false, slots, actor: testActor });
  assertEqual(moved.ok, true, 'plain move succeeds');
  if (moved.ok) {
    assertEqual(moved.swapped, false, 'plain move is not a swap');
    assertEqual(moved.rows[0]?.dayOfWeek, 3, 'row moved to the target day');
    assertEqual(moved.rows[0]?.startPeriodNo, 5, 'row moved to the target period');
    assertEqual(moved.rows[0]?.manualMutationFence != null, true, 'moved row carries a mutation fence');
  }
  const movedDoc = await db.collection('classSchedules').findOne({ _id: 'sch-move-a' });
  assertEqual(movedDoc?.dayOfWeek, 3, 'move is persisted');
  assertEqual(movedDoc?.startSlotId, 'slot-5', 'move updates slot references');
  const audit = await db.collection('scheduleAuditLogs').findOne({ generationId: 'g-swap-1', operation: 'MOVE', 'affectedScheduleIds.0': 'sch-move-a' });
  assert(audit !== null, 'successful move writes a MOVE audit record');
  assertEqual((audit as unknown as { outcome: string })?.outcome, 'SUCCESS', 'audit outcome is SUCCESS');
  assertEqual((audit as unknown as { actorUserId: string })?.actorUserId, 'test-user-system', 'audit records the actor');
  const auditBefore = (audit as unknown as { before: Array<{ _id: string }> | null });
  assertEqual(auditBefore?.before?.[0]?._id, 'sch-move-a', 'audit carries the before row');
  const auditAfter = (audit as unknown as { after: Array<{ dayOfWeek: number }> | null });
  assertEqual(auditAfter?.after?.[0]?.dayOfWeek, 3, 'audit carries the after row');

  // Case B: same-span swap exchanges the two rows across cells.
  await db.collection('classSchedules').insertMany([
    scheduleRow('g-swap-1', 'attempt-s1', 'sch-block-a', 'course-1', 'ta-1', 'section-A', 1, 1),
    scheduleRow('g-swap-1', 'attempt-s1', 'sch-block-b', 'course-1', 'ta-1', 'section-A', 1, 2),
  ]);
  const swapped = await swapSchedules({ db, generationId: 'g-swap-1', scheduleId: 'sch-block-a', targetDay: 2, targetPeriod: 1, force: false, slots, actor: testActor });
  assertEqual(swapped.ok, true, 'same-span swap succeeds');
  if (swapped.ok) {
    assertEqual(swapped.swapped, true, 'same-span move is a swap');
    const a = swapped.rows.find((r) => r._id === 'sch-block-a');
    const b = swapped.rows.find((r) => r._id === 'sch-block-b');
    assertEqual(a?.dayOfWeek, 2, 'dragged block lands on the partner cell');
    assertEqual(b?.dayOfWeek, 1, 'partner block lands on the dragged cell');
  }

  // Case C: Java block swap permits different spans — the occupant that
  // starts on the drop cell is the unpinned partner; span is not part of
  // Java's qualification. The exchange applies (src → drop cell, partner → src cell).
  await db.collection('classSchedules').insertMany([
    {
      ...scheduleRow('g-swap-1', 'attempt-s1', 'sch-overlap-src', 'course-1', 'ta-1', 'section-A', 2, 2),
    },
    {
      ...scheduleRow('g-swap-1', 'attempt-s1', 'sch-overlap-wide', 'course-1', 'ta-1', 'section-A', 3, 2),
      startSlotId: 'slot-3',
      endSlotId: 'slot-4',
      startPeriodNo: 3,
      endPeriodNo: 4,
    },
    // A row from a previous attempt of the same generation — must never be editable.
    scheduleRow('g-swap-1', 'attempt-OLD', 'sch-other-attempt', 'course-1', 'ta-1', 'section-A', 1, 1),
  ]);
  const overlap = await swapSchedules({ db, generationId: 'g-swap-1', scheduleId: 'sch-overlap-src', targetDay: 2, targetPeriod: 3, force: false, slots, actor: testActor });
  assertEqual(overlap.ok, true, 'different-span occupant becomes the block partner (Java swap())');
  if (overlap.ok) {
    assertEqual(overlap.swapped, true, 'different-span block exchange applies');
    const a = overlap.rows.find((r) => r._id === 'sch-overlap-src');
    const w = overlap.rows.find((r) => r._id === 'sch-overlap-wide');
    assert(JSON.stringify([a?.startPeriodNo, a?.endPeriodNo]) === '[3,3]', 'dragged session keeps its single-period span at the drop cell');
    assert(JSON.stringify([w?.dayOfWeek, w?.startPeriodNo, w?.endPeriodNo]) === '[2,2,3]', 'partner lands on the dragged cell at P2-P3, span preserved');
  }
  const cStill = await db.collection('classSchedules').findOne({ _id: 'sch-overlap-src' });
  assertEqual(cStill?.dayOfWeek, 2, 'swapped rows stay on the same day');
  assertEqual(cStill?.startPeriodNo, 3, 'dragged row persisted at the drop cell');

  // C2: a stale pinned partner is rejected — never silently swapped anyway.
  const pinnedStale = await swapSchedules({ db, generationId: 'g-swap-1', scheduleId: 'sch-overlap-src', targetDay: 2, targetPeriod: 3, targetScheduleId: 'not-even-there', force: false, slots, actor: testActor });
  assertEqual(pinnedStale.ok, false, 'stale pinned partner refuses');
  if (!pinnedStale.ok) {
    assertEqual(pinnedStale.reason, 'invalid_position', 'stale pinned partner reports invalid_position');
    assert(((pinnedStale.conflicts[0] ?? { message: '' }).message).includes('Swap partner no longer occupies the drop cell'), 'stale pinned partner carries the Java message');
  }

  // C3: a valid pinned partner swap succeeds and pins to that exact row.
  await db.collection('classSchedules').insertMany([
    scheduleRow('g-swap-1', 'attempt-s1', 'sch-pin-a', 'course-1', 'ta-1', 'section-A', 4, 1),
    scheduleRow('g-swap-1', 'attempt-s1', 'sch-pin-b', 'course-1', 'ta-1', 'section-A', 4, 3),
  ]);
  const pinned = await swapSchedules({ db, generationId: 'g-swap-1', scheduleId: 'sch-pin-a', targetDay: 3, targetPeriod: 4, targetScheduleId: 'sch-pin-b', force: false, slots, actor: testActor });
  assertEqual(pinned.ok, true, 'pinned partner swap succeeds');
  const pinDoc = await db.collection('classSchedules').findOne({ _id: 'sch-pin-a' });
  assertEqual(pinDoc?.dayOfWeek, 3, 'pinned row moved to the target day');
  assertEqual(pinDoc?.startPeriodNo, 4, 'pinned row moved to the target period');
  const pinPartner = await db.collection('classSchedules').findOne({ _id: 'sch-pin-b' });
  assertEqual(pinPartner?.dayOfWeek, 1, 'pinned partner landed on the source day');
  assertEqual(pinPartner?.startPeriodNo, 4, 'pinned partner landed on the source period');

  // Case D: the displaced partner would land on a cell with a staying row that
  // already teaches there — hard lecturer clash, never forceable.
  await db.collection('classSchedules').insertMany([
    scheduleRow('g-swap-1', 'attempt-s1', 'sch-d1', 'course-1', 'ta-1', 'section-A', 2, 2),
    scheduleRow('g-swap-1', 'attempt-s1', 'sch-d2', 'course-1', 'ta-1', 'section-A', 1, 4),
    scheduleRow('g-swap-1', 'attempt-s1', 'sch-d3', 'course-1', 'ta-2', 'section-C', 2, 2),
  ]);
  const clashed = await swapSchedules({ db, generationId: 'g-swap-1', scheduleId: 'sch-d1', targetDay: 4, targetPeriod: 1, force: false, slots, actor: testActor });
  assertEqual(clashed.ok, false, 'partner clash refuses');
  if (!clashed.ok) {
    assertEqual(clashed.reason, 'invalid_state', 'hard lecturer clash reports invalid_state');
    assert(clashed.conflicts.some((c) => c.message.includes('Lecturer clash')), 'clash message names the lecturer clash');
  }
  const untouched = await db.collection('classSchedules').findOne({ _id: 'sch-d2' });
  assertEqual(untouched?.dayOfWeek, 4, 'refused swap leaves the partner untouched');
  const forced = await swapSchedules({ db, generationId: 'g-swap-1', scheduleId: 'sch-d1', targetDay: 4, targetPeriod: 1, force: true, forceReason: 'manual override attempt', slots, actor: testActor });
  assertEqual(forced.ok, false, 'force never overrides a hard lecturer clash');
  const forcedDoc = await db.collection('classSchedules').findOne({ _id: 'sch-d1' });
  assertEqual(forcedDoc?.dayOfWeek, 2, 'forced refusal still writes nothing');

  // Case E: guard rails.
  const pending = await swapSchedules({ db, generationId: 'g-swap-pending', scheduleId: 'whatever', targetDay: 1, targetPeriod: 1, force: false, slots, actor: testActor });
  assertEqual(pending.ok, false, 'PENDING generation is not rearrangeable');
  if (!pending.ok) assertEqual(pending.reason, 'invalid_state', 'PENDING guard reports invalid_state');
  const outOfRange = await swapSchedules({ db, generationId: 'g-swap-1', scheduleId: 'sch-block-a', targetDay: 6, targetPeriod: 1, force: false, slots, actor: testActor });
  assertEqual(outOfRange.ok, false, 'day 6 is rejected');
  if (!outOfRange.ok) assertEqual(outOfRange.reason, 'invalid_position', 'day 6 reports invalid_position');
  await db.collection('classSchedules').insertOne({
    ...scheduleRow('g-swap-1', 'attempt-s1', 'sch-p6', 'course-1', 'ta-1', 'section-A', 5, 1),
    startSlotId: 'slot-5',
    endSlotId: 'slot-6',
    startPeriodNo: 5,
    endPeriodNo: 6,
  });
  const beyondP6 = await swapSchedules({ db, generationId: 'g-swap-1', scheduleId: 'sch-p6', targetDay: 2, targetPeriod: 6, force: false, slots, actor: testActor });
  assertEqual(beyondP6.ok, false, 'span crossing P6 is rejected');
  if (!beyondP6.ok) assertEqual(beyondP6.reason, 'invalid_position', 'span crossing P6 reports invalid_position');

  // Case F: a row from a different attempt cannot be moved.
  const stale = await swapSchedules({ db, generationId: 'g-swap-1', scheduleId: 'sch-other-attempt', targetDay: 1, targetPeriod: 1, force: false, slots, actor: testActor });
  assertEqual(stale.ok, false, 'stale attempt rows are not editable');
  if (!stale.ok) assertEqual(stale.reason, 'not_found', 'stale attempt reports not_found');
}

async function testCellSwap(db: Db): Promise<void> {
  const { swapSchedules } = await import('./swap-service.ts');
  const slots = new Map<string, { periodNo: number; startTime: string; endTime: string }>();
  for (let p = 1; p <= 6; p++) {
    slots.set(`slot-${p}`, { periodNo: p, startTime: `${8 + p}:00`, endTime: `${9 + p}:00` });
  }

  await insertGeneration(db, {
    _id: 'g-cell-1',
    status: 'PUBLISHED',
    generationAttemptId: 'attempt-cell-1',
    publishedAt: new Date('2026-10-01T00:00:00Z'),
    finishedAt: new Date('2026-10-01T00:00:00Z'),
    persistenceStatus: 'COMPLETED',
  });

  // Case G: single-period exchange between adjacent cells keeps both spans.
  await db.collection('classSchedules').insertMany([
    scheduleRow('g-cell-1', 'attempt-cell-1', 'sch-g1', 'course-1', 'ta-1', 'section-A', 1, 1),
  ]);
  const gswap = await swapSchedules({ db, generationId: 'g-cell-1', scheduleId: 'sch-g1', sourceDay: 1, sourcePeriod: 1, targetDay: 1, targetPeriod: 2, mode: 'cell', force: false, slots, actor: testActor });
  assertEqual(gswap.ok, true, 'single-cell swap succeeds into an empty cell');
  if (gswap.ok) {
    assertEqual(gswap.swapped, false, 'exchange into an empty adjacent cell is not a swap');
    const afterRow = await db.collection('classSchedules').findOne({ generationId: 'g-cell-1', dayOfWeek: 1, startPeriodNo: 2 });
    assert(!!afterRow, 'single-cell source moved to the adjacent cell');
  }

  // Case H: multi-period source decomposes around the grabbed cell.
  await db.collection('classSchedules').insertOne({
    _id: 'sch-h-src',
    generationId: 'g-cell-1',
    generationAttemptId: 'attempt-cell-1',
    termId: 'term-cell-1',
    teachingAssignmentId: 'ta-h1',
    teachingGroupId: null,
    dayOfWeek: 1,
    startSlotId: 'slot-1',
    endSlotId: 'slot-2',
    startPeriodNo: 1,
    endPeriodNo: 2,
    scheduleStatus: 'PENDING',
    scheduleType: 'COURSE',
    meetingType: 'LECTURE',
    courseCode: 'CS-9000',
    courseName: 'Cell Swap Probe',
    staffIds: ['staff-9'],
    staffNames: ['Cell Lecturer'],
    sectionName: 'B',
    sectionIds: ['section-B'],
    semesterNo: 4,
    createdAt: now(),
  });
  await db.collection('classSchedules').insertOne({
    _id: 'sch-h-tgt',
    generationId: 'g-cell-1',
    generationAttemptId: 'attempt-cell-1',
    termId: 'term-cell-1',
    teachingAssignmentId: 'ta-h2',
    teachingGroupId: null,
    dayOfWeek: 2,
    startSlotId: 'slot-1',
    endSlotId: 'slot-1',
    startPeriodNo: 1,
    endPeriodNo: 1,
    scheduleStatus: 'PENDING',
    scheduleType: 'COURSE',
    meetingType: 'LECTURE',
    courseCode: 'CS-9001',
    courseName: 'Cell Swap Partner',
    staffIds: ['staff-9'],
    staffNames: ['Cell Lecturer'],
    sectionName: 'B',
    sectionIds: ['section-B'],
    semesterNo: 4,
    createdAt: now(),
  });
  const hswap = await swapSchedules({ db, generationId: 'g-cell-1', scheduleId: 'sch-h-src', sourceDay: 1, sourcePeriod: 2, targetDay: 2, targetPeriod: 1, mode: 'cell', force: false, slots, actor: testActor });
  assertEqual(hswap.ok, true, 'multi-period source cell-swap succeeds');
  if (hswap.ok) {
    const parts = hswap.rows.map((r) => `${r.dayOfWeek}@${r.startPeriodNo}-${r.endPeriodNo}` as const).sort();
    assertEqual(parts.join(','), '1@1-1,1@2-2,2@1-1', 'decomposition produces source head/tail and moved partner exactly');
    const parents = await db.collection('classSchedules').find({ _id: { $in: ['sch-h-src', 'sch-h-tgt'] } }).toArray();
    assertEqual(parents.length, 0, 'parent rows are removed, parts replace them');
    const head = await db.collection('classSchedules').findOne({ generationId: 'g-cell-1', dayOfWeek: 1, startPeriodNo: 1, courseCode: 'CS-9000' });
    const tail = await db.collection('classSchedules').findOne({ generationId: 'g-cell-1', dayOfWeek: 2, startPeriodNo: 1, courseCode: 'CS-9000' });
    const partnerBack = await db.collection('classSchedules').findOne({ generationId: 'g-cell-1', dayOfWeek: 1, startPeriodNo: 2, courseCode: 'CS-9001' });
    assert(!!head && !!tail && !!partnerBack, 'all three parts exist: source head at P1, source tail at day 2 P1, partner back at day 1 P2');
    assertEqual((head as { endPeriodNo?: number })?.endPeriodNo, 1, 'source head occupies P1 only');
    assertEqual((tail as { endPeriodNo?: number })?.endPeriodNo, 1, 'source tail occupies P1 of day 2');
    assertEqual((partnerBack as { endPeriodNo?: number })?.endPeriodNo, 2, 'partner occupies the grabbed cell on day 1');
  }

  // Case I: shared-group decomposition preserves teachingGroupId.
  await db.collection('classSchedules').insertOne({
    _id: 'sch-i-grp',
    generationId: 'g-cell-1',
    generationAttemptId: 'attempt-cell-1',
    termId: 'term-cell-1',
    teachingAssignmentId: null,
    teachingGroupId: 'grp-9000',
    dayOfWeek: 3,
    startSlotId: 'slot-1',
    endSlotId: 'slot-2',
    startPeriodNo: 1,
    endPeriodNo: 2,
    scheduleStatus: 'PENDING',
    scheduleType: 'COURSE',
    meetingType: 'LAB',
    courseCode: 'CS-9100',
    courseName: 'Cell Swap Group',
    staffIds: ['staff-5'],
    staffNames: ['Group Lecturer'],
    sectionName: 'B',
    sectionIds: ['section-B'],
    semesterNo: 4,
    createdAt: now(),
  });
  const igroup = await swapSchedules({ db, generationId: 'g-cell-1', scheduleId: 'sch-i-grp', sourceDay: 3, sourcePeriod: 2, targetDay: 3, targetPeriod: 3, mode: 'cell', force: false, slots, actor: testActor });
  assertEqual(igroup.ok, true, 'shared-group teleport succeeds (Java swapCell → swap() fallback)');
  const igroupParts = await db.collection('classSchedules').find({ generationId: 'g-cell-1', teachingGroupId: 'grp-9000' }).toArray();
  assert(igroupParts.length === 1, 'Java block fallback moves the whole shared group — no decomposition on an empty drop cell');
  assertEqual(igroupParts[0]?._id, 'sch-i-grp', 'Java block fallback moves the session in place — parent id kept');
  assertEqual(igroupParts[0]?.startPeriodNo, 3, 'teleported session starts at the drop cell P3');
  assertEqual(igroupParts[0]?.endPeriodNo, 4, 'span preserved after teleport');
  assertEqual(igroupParts[0]?.dayOfWeek, 3, 'teleported session keeps the drop day');

  // Case J: special-block in the target cell swaps cleanly (different lecturers, same span).
  await db.collection('classSchedules').insertOne({
    _id: 'sch-j-a',
    generationId: 'g-cell-1',
    generationAttemptId: 'attempt-cell-1',
    termId: 'term-cell-1',
    teachingAssignmentId: 'ta-1',
    teachingGroupId: null,
    dayOfWeek: 1,
    startSlotId: 'slot-3',
    endSlotId: 'slot-3',
    startPeriodNo: 3,
    endPeriodNo: 3,
    scheduleStatus: 'PENDING',
    scheduleType: 'COURSE',
    meetingType: 'LECTURE',
    courseCode: 'CS-9200',
    courseName: 'Cell Swap A',
    staffIds: ['staff-1'],
    staffNames: ['Daw Lecturer'],
    sectionName: 'A',
    sectionIds: ['section-A'],
    semesterNo: 4,
    createdAt: now(),
  });
  await db.collection('classSchedules').insertOne({
    _id: 'sch-j-spec',
    generationId: 'g-cell-1',
    generationAttemptId: 'attempt-cell-1',
    termId: 'term-cell-1',
    teachingAssignmentId: null,
    teachingGroupId: null,
    dayOfWeek: 1,
    startSlotId: 'slot-3',
    endSlotId: 'slot-3',
    startPeriodNo: 3,
    endPeriodNo: 3,
    scheduleStatus: 'PENDING',
    scheduleType: 'ASSIGNMENT',
    meetingType: null,
    staffIds: [],
    staffNames: [],
    semesterNo: 4,
    createdAt: now(),
  });
  await db.collection('classSchedules').insertOne({
    _id: 'sch-j-b',
    generationId: 'g-cell-1',
    generationAttemptId: 'attempt-cell-1',
    termId: 'term-cell-1',
    teachingAssignmentId: 'ta-2',
    teachingGroupId: null,
    dayOfWeek: 1,
    startSlotId: 'slot-4',
    endSlotId: 'slot-4',
    startPeriodNo: 4,
    endPeriodNo: 4,
    scheduleStatus: 'PENDING',
    scheduleType: 'COURSE',
    meetingType: 'LECTURE',
    courseCode: 'CS-9201',
    courseName: 'Cell Swap B',
    staffIds: ['staff-8'],
    staffNames: ['Other Lecturer'],
    sectionName: 'A',
    sectionIds: ['section-A'],
    semesterNo: 4,
    createdAt: now(),
  });
  const jswap = await swapSchedules({ db, generationId: 'g-cell-1', scheduleId: 'sch-j-a', sourceDay: 1, sourcePeriod: 3, targetDay: 1, targetPeriod: 4, mode: 'cell', force: false, slots, actor: testActor });
  assertEqual(jswap.ok, true, 'cell swap with a special block in the cell succeeds');
  if (jswap.ok) {
    const jSpec = await db.collection('classSchedules').findOne({ _id: 'sch-j-spec' });
    assertEqual(jSpec != null, true, 'special block survives the cell swap');
  }

  // Case K: cell mode lecturer conflicts are SOFT — refused without force, ok with it,
  // and a staying third row in the exchanged window is what trips the clash (the
  // swapped pair itself never conflicts).
  await db.collection('classSchedules').insertMany([
    {
      _id: 'sch-k-1',
      generationId: 'g-cell-1',
      generationAttemptId: 'attempt-cell-1',
      termId: 'term-cell-1',
      teachingAssignmentId: 'ta-3',
      teachingGroupId: null,
      dayOfWeek: 4,
      startSlotId: 'slot-1',
      endSlotId: 'slot-1',
      startPeriodNo: 1,
      endPeriodNo: 1,
      scheduleStatus: 'PENDING',
      scheduleType: 'COURSE',
      meetingType: 'LECTURE',
      courseCode: 'CS-9300',
      courseName: 'Cell Swap K One',
      staffIds: ['staff-1'],
      staffNames: ['Daw Lecturer'],
      sectionName: 'A',
      sectionIds: ['section-A'],
      semesterNo: 4,
      createdAt: now(),
    },
    {
      _id: 'sch-k-2',
      generationId: 'g-cell-1',
      generationAttemptId: 'attempt-cell-1',
      termId: 'term-cell-1',
      teachingAssignmentId: 'ta-4',
      teachingGroupId: null,
      dayOfWeek: 2,
      startSlotId: 'slot-3',
      endSlotId: 'slot-3',
      startPeriodNo: 3,
      endPeriodNo: 3,
      scheduleStatus: 'PENDING',
      scheduleType: 'COURSE',
      meetingType: 'LECTURE',
      courseCode: 'CS-9301',
      courseName: 'Cell Swap K Two',
      staffIds: ['staff-1'],
      staffNames: ['Daw Lecturer'],
      sectionName: 'A',
      sectionIds: ['section-A'],
      semesterNo: 4,
      createdAt: now(),
    },
    {
      _id: 'sch-k-3',
      generationId: 'g-cell-1',
      generationAttemptId: 'attempt-cell-1',
      termId: 'term-cell-1',
      teachingAssignmentId: 'ta-5',
      teachingGroupId: null,
      dayOfWeek: 2,
      startSlotId: 'slot-3',
      endSlotId: 'slot-3',
      startPeriodNo: 3,
      endPeriodNo: 3,
      scheduleStatus: 'PENDING',
      scheduleType: 'COURSE',
      meetingType: 'LECTURE',
      courseCode: 'CS-9302',
      courseName: 'Cell Swap K Three',
      staffIds: ['staff-1'],
      staffNames: ['Daw Lecturer'],
      sectionName: 'C',
      sectionIds: ['section-C'],
      semesterNo: 4,
      createdAt: now(),
    },
  ]);
  const krefuse = await swapSchedules({ db, generationId: 'g-cell-1', scheduleId: 'sch-k-1', sourceDay: 4, sourcePeriod: 1, targetDay: 2, targetPeriod: 3, mode: 'cell', force: false, forceReason: undefined, slots, actor: testActor });
  assertEqual(krefuse.ok, false, 'lecturer clash with a staying third row refused without force');
  if (!krefuse.ok) assert(krefuse.conflicts.some((c) => c.message.includes('Lecturer clash')), 'refusal names the lecturer clash');
  const kforce = await swapSchedules({ db, generationId: 'g-cell-1', scheduleId: 'sch-k-1', sourceDay: 4, sourcePeriod: 1, targetDay: 2, targetPeriod: 3, mode: 'cell', force: true, forceReason: 'staggered teaching load review', slots, actor: testActor });
  assertEqual(kforce.ok, true, 'force with a written reason applies the cell swap');
  const kforceNoReason = await swapSchedules({ db, generationId: 'g-cell-1', scheduleId: 'sch-k-2', sourceDay: 4, sourcePeriod: 2, targetDay: 4, targetPeriod: 1, mode: 'cell', force: true, forceReason: '', slots, actor: testActor });
  assertEqual(kforceNoReason.ok, false, 'force without a written reason is rejected');
  if (!kforceNoReason.ok) assertEqual(kforceNoReason.conflicts[0]?.code, 'FORCE_REASON_REQUIRED', 'missing reason reports FORCE_REASON_REQUIRED');

  // Case L: swapping the single grabbed cell onto itself is a no-op.
  await db.collection('classSchedules').insertOne({
    _id: 'sch-l-1',
    generationId: 'g-cell-1',
    generationAttemptId: 'attempt-cell-1',
    termId: 'term-cell-1',
    teachingAssignmentId: 'ta-6',
    teachingGroupId: null,
    dayOfWeek: 5,
    startSlotId: 'slot-5',
    endSlotId: 'slot-5',
    startPeriodNo: 5,
    endPeriodNo: 5,
    scheduleStatus: 'PENDING',
    scheduleType: 'COURSE',
    meetingType: 'LECTURE',
    courseCode: 'CS-9400',
    courseName: 'No-op Cell Probe',
    staffIds: ['staff-6'],
    staffNames: ['Noop Lecturer'],
    sectionName: 'B',
    sectionIds: ['section-B'],
    semesterNo: 4,
    createdAt: now(),
  });
  const noop = await swapSchedules({ db, generationId: 'g-cell-1', scheduleId: 'sch-l-1', sourceDay: 5, sourcePeriod: 5, targetDay: 5, targetPeriod: 5, mode: 'cell', force: false, slots, actor: testActor });
  assertEqual(noop.ok, true, 'same-cell drop is a no-op, not an error');
  if (noop.ok) assertEqual(noop.swapped, false, 'same-cell drop does not register a swap');
  const stillThere = await db.collection('classSchedules').findOne({ _id: 'sch-l-1' });
  assert(!!stillThere, 'no-op keeps the row in place');

  // Case M: decomposition preserves room allocation on every part. Room fields
  // are a Next.js extension (the Java ClassSchedule entity has none), so the
  // cell split must copy them from the template instead of rebuilding a
  // whitelist that silently leaves every created part "not assigned".
  await db.collection('classSchedules').insertMany([
    {
      _id: 'sch-m-src',
      generationId: 'g-cell-1',
      generationAttemptId: 'attempt-cell-1',
      termId: 'term-cell-1',
      teachingAssignmentId: 'ta-m1',
      teachingGroupId: null,
      dayOfWeek: 4,
      startSlotId: 'slot-5',
      endSlotId: 'slot-6',
      startPeriodNo: 5,
      endPeriodNo: 6,
      scheduleStatus: 'PENDING',
      scheduleType: 'COURSE',
      meetingType: 'LECTURE',
      courseCode: 'CS-9500',
      courseName: 'Room Preservation Source',
      staffId: 'staff-31',
      staffName: 'Room Lecturer',
      staffIds: ['staff-31'],
      staffNames: ['Room Lecturer'],
      sectionName: 'B',
      sections: ['B'],
      sectionIds: ['section-B'],
      semesterNo: 4,
      roomId: 'room-m-src',
      roomNumber: 'M201',
      building: 'MAIN',
      roomType: 'CLASS',
      roomFloor: 2,
      roomCapacity: 80,
      cohortSize: 45,
      capacityStatus: 'KNOWN',
      createdAt: now(),
    },
    {
      _id: 'sch-m-tgt',
      generationId: 'g-cell-1',
      generationAttemptId: 'attempt-cell-1',
      termId: 'term-cell-1',
      teachingAssignmentId: 'ta-m2',
      teachingGroupId: null,
      dayOfWeek: 2,
      startSlotId: 'slot-5',
      endSlotId: 'slot-5',
      startPeriodNo: 5,
      endPeriodNo: 5,
      scheduleStatus: 'PENDING',
      scheduleType: 'COURSE',
      meetingType: 'LAB',
      courseCode: 'CS-9501',
      courseName: 'Room Preservation Partner',
      staffId: 'staff-32',
      staffName: 'Partner Lecturer',
      staffIds: ['staff-32'],
      staffNames: ['Partner Lecturer'],
      sectionName: 'B',
      sections: ['B'],
      sectionIds: ['section-B'],
      semesterNo: 4,
      roomId: 'room-m-tgt',
      roomNumber: 'N105',
      building: 'NEW',
      roomType: 'LAB',
      roomFloor: 1,
      roomCapacity: 40,
      cohortSize: 30,
      capacityStatus: 'KNOWN',
      createdAt: now(),
    },
  ]);
  const mswap = await swapSchedules({ db, generationId: 'g-cell-1', scheduleId: 'sch-m-src', sourceDay: 4, sourcePeriod: 6, targetDay: 2, targetPeriod: 5, mode: 'cell', force: false, slots, actor: testActor });
  assertEqual(mswap.ok, true, 'room-preservation cell swap succeeds');
  if (mswap.ok) {
    const roomOf = (r: Record<string, unknown>): string =>
      [r.roomId, r.roomNumber, r.building, r.roomType, r.roomFloor, r.roomCapacity, r.cohortSize, r.capacityStatus].join('|');
    const srcParts = await db.collection('classSchedules').find({ generationId: 'g-cell-1', courseCode: 'CS-9500' }).toArray();
    const tgtParts = await db.collection('classSchedules').find({ generationId: 'g-cell-1', courseCode: 'CS-9501' }).toArray();
    assertEqual(srcParts.length, 2, 'source splits into a head part and the exchanged cell');
    assertEqual(tgtParts.length, 1, 'single-period partner moves back as one part');
    for (const part of srcParts) {
      assertEqual(roomOf(part), 'room-m-src|M201|MAIN|CLASS|2|80|45|KNOWN', 'every source part keeps its room allocation');
      assertEqual(part.staffName, 'Room Lecturer', 'source parts keep template staff metadata');
      assertEqual((part.sections as string[] | undefined)?.[0], 'B', 'source parts keep template section metadata');
    }
    for (const part of tgtParts) {
      assertEqual(roomOf(part), 'room-m-tgt|N105|NEW|LAB|1|40|30|KNOWN', 'the exchanged partner keeps its room allocation');
    }
    assertEqual(mswap.rows.length, 3, 'swap-cell response returns all three decomposed parts');
  }
}

function scheduleRow(
  generationId: string,
  attemptId: string,
  id: string,
  courseId: string,
  assignmentId: string,
  sectionId: string,
  period = 1,
  day = 1,
): AttemptScopedScheduleRow {
  return {
    _id: id,
    generationId,
    generationAttemptId: attemptId,
    termId: 'term-test',
    teachingAssignmentId: assignmentId,
    teachingGroupId: null,
    dayOfWeek: day,
    startSlotId: `slot-${period}`,
    endSlotId: `slot-${period}`,
    startPeriodNo: period,
    endPeriodNo: period,
    scheduleStatus: 'PENDING',
    scheduleType: 'COURSE',
    meetingType: 'LECTURE',
    courseCode: courseId === 'course-1' ? 'CS-401' : 'CS-402',
    courseName: 'Test Course',
    staffName: 'Daw Lecturer',
    staffIds: ['staff-1'],
    sectionName: sectionId === 'section-A' ? 'A' : 'CS',
    sectionIds: [sectionId],
    semesterId: 'semester-4',
    semesterNo: 4,
    createdAt: now(),
  };
}

async function seedPublishFixture(db: Db, generationId: string): Promise<void> {
  const course = {
    _id: 'course-1',
    courseCode: 'CS-401',
    courseName: 'Software Engineering',
    semesterId: 'semester-4',
    semesterNo: 4,
    unitId: 'unit-cs',
    unitName: 'CS',
    isRequired: true,
    majorCode: 'CS',
  };
  const staff: StaffRef & { _id: string } = {
    _id: 'staff-1',
    staffName: 'Daw Lecturer',
    unitId: 'unit-cs',
    unitName: 'CS',
  };
  const section: SectionRef & { _id: string } = { _id: 'section-A', sectionName: 'A' };
  const slot: TimeSlotRef & { _id: string } = {
    _id: 'slot-1',
    periodNo: 1,
    startTime: '09:00',
    endTime: '09:50',
    displayOrder: 1,
  };
  const requirement: CourseMeetingRequirementRef & { _id: string } = {
    _id: 'cmr-1',
    courseId: course._id,
    meetingType: 'LECTURE',
    sessionsPerWeek: 1,
    periodsPerSession: 1,
  };

  await Promise.all([
    db.collection<DocumentWithStringId>('courses').insertOne(course),
    db.collection<DocumentWithStringId>('staff').insertOne(staff),
    db.collection<DocumentWithStringId>('sections').insertOne(section),
    db.collection<DocumentWithStringId>('timeSlots').insertOne(slot),
    db.collection<DocumentWithStringId>('courseMeetingRequirements').insertOne(requirement),
    db.collection<DocumentWithStringId>('majors').insertOne({
      _id: 'major-CS',
      majorCode: 'CS',
      majorName: 'Computer Science',
    }),
    db.collection<DocumentWithStringId>('teachingAssignments').insertOne({
      _id: 'ta-1',
      termId: 'term-test',
      courseId: course._id,
      staffId: staff._id,
      sectionId: section._id,
      assignmentStatus: 'ACTIVE',
    }),
    db.collection<DocumentWithStringId>('students').insertOne({
      _id: 'student-1',
      termId: 'term-test',
      sectionId: section._id,
      sectionName: section.sectionName,
      majorCode: 'CS',
      majorId: 'major-CS',
    }),
    db.collection<DocumentWithStringId>('timetableLobbies').insertOne({
      _id: 'lobby-1',
      termId: 'term-test',
      generationId,
      status: 'GENERATING',
      memberIds: ['staff-1'],
      createdAt: now(),
      updatedAt: now(),
    }),
  ]);
}

async function testPublish(db: Db): Promise<void> {
  const generationId = 'g-publish-1';
  await seedPublishFixture(db, generationId);
  const row = scheduleRow(generationId, 'attempt-pub', 'sch-pub-1', 'course-1', 'ta-1', 'section-A');
  await db.collection<AttemptScopedScheduleRow>('classSchedules').insertOne(row);
  await db.collection<GenerationDoc>('generationSessions').insertOne(
    generationDoc({
      _id: generationId,
      status: 'COMPLETED',
      generationAttemptId: 'attempt-pub',
      persistenceStatus: 'COMPLETED',
      expectedScheduleCount: 1,
      persistedScheduleCount: 1,
      resultHash: computeResultHash([row]),
      scope: { 'semester-4': ['section-A'] },
    }),
  );

  const result = await publishGeneration(db, {
    generationId,
    actor: { role: 'hod', staffId: 'staff-1' },
  });
  assertEqual(result.ok, true, 'valid draft publishes');
  if (result.ok) {
    assertEqual(result.confirmedSchedules, 1, 'publish confirms the attempt rows');
    assertEqual(result.completedLobbies, 1, 'publish completes the lobby');
  }
  const published = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: generationId });
  assertEqual(published?.status, 'PUBLISHED', 'generation is PUBLISHED');
  const confirmed = await db.collection<DocumentWithStringId>('classSchedules').findOne({ _id: 'sch-pub-1' });
  assertEqual(confirmed?.scheduleStatus, 'CONFIRMED', 'schedule is CONFIRMED');
  const lobby = await db.collection<DocumentWithStringId>('timetableLobbies').findOne({ _id: 'lobby-1' });
  assertEqual(lobby?.status, 'COMPLETED', 'lobby is COMPLETED');

  const again = await publishGeneration(db, {
    generationId,
    actor: { role: 'hod', staffId: 'staff-1' },
  });
  assertEqual(again.ok, true, 'repeat publish is idempotent');
  if (again.ok) assertEqual(again.alreadyPublished, true, 'repeat publish reports alreadyPublished');

  // Invalid attempt metadata is refused before status promotion.
  const badId = 'g-publish-bad';
  const badRow = scheduleRow(badId, 'attempt-bad', 'sch-bad-1', 'course-1', 'ta-1', 'section-A');
  await db.collection<AttemptScopedScheduleRow>('classSchedules').insertOne(badRow);
  await db.collection<GenerationDoc>('generationSessions').insertOne(
    generationDoc({
      _id: badId,
      status: 'COMPLETED',
      generationAttemptId: 'attempt-bad',
      persistenceStatus: 'COMPLETED',
      expectedScheduleCount: 2,
      persistedScheduleCount: 2,
      resultHash: computeResultHash([badRow]),
      scope: { 'semester-4': ['section-A'] },
    }),
  );
  const bad = await publishGeneration(db, {
    generationId: badId,
    actor: { role: 'hod', staffId: 'staff-1' },
  });
  assertEqual(bad.ok, false, 'invalid draft is refused');
  if (!bad.ok) assertEqual(bad.status, 'validation_failed', 'refusal is validation_failed');
  const badAfter = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: badId });
  assertEqual(badAfter?.status, 'COMPLETED', 'failed publish leaves the draft COMPLETED');

  // A second publish demotes the previous PUBLISHED generation.
  const secondId = 'g-publish-2';
  const secondRow = scheduleRow(secondId, 'attempt-pub-2', 'sch-pub-2', 'course-1', 'ta-1', 'section-A');
  await db.collection<AttemptScopedScheduleRow>('classSchedules').insertOne(secondRow);
  const secondGeneration = generationDoc({
    _id: secondId,
    status: 'COMPLETED',
    generationAttemptId: 'attempt-pub-2',
    persistenceStatus: 'COMPLETED',
    expectedScheduleCount: 1,
    persistedScheduleCount: 1,
    resultHash: computeResultHash([secondRow]),
    scope: { 'semester-4': ['section-A'] },
    createdAt: new Date(Date.now() + 1_000),
  });
  await db.collection<GenerationDoc>('generationSessions').insertOne(secondGeneration);
  const second = await publishGeneration(db, {
    generationId: secondId,
    actor: { role: 'hod', staffId: 'staff-1' },
  });
  assertEqual(second.ok, true, 'second draft publishes');
  if (second.ok) assertEqual(second.demotedGenerations, 1, 'previous published generation is demoted');
  const previous = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: generationId });
  assertEqual(previous?.status, 'COMPLETED', 'previous published generation is COMPLETED');
}

async function main(): Promise<void> {
  assert(isIsolatedGenerationDbName(TEST_DB), 'test database name is isolated');
  assert(TEST_DB !== CLONE_DB, 'test database is not the clone');
  assert(TEST_DB !== 'uniconnect', 'test database is not production');
  assertIsolatedGenerationDbName(TEST_DB);

  const client = new MongoClient(URI, { serverSelectionTimeoutMS: 5_000 });
  await client.connect();
  const testDb = client.db(TEST_DB);
  let before: Record<string, number> = {};
  let after: Record<string, number> = {};

  try {
    // Fingerprint is read-only and happens before any test write.
    before = await fingerprintClone(client);
    console.log(`test db: ${TEST_DB}`);
    console.log(`clone fingerprint before: ${JSON.stringify(before)}`);

    await testIndexes(testDb);
    await testJobRepository(testDb);
    await testCoordinator(testDb);
    await testRepositoryFencing(testDb);
    await testPublish(testDb);
    await testRepublish(testDb);
    await testSwap(testDb);
    await testCellSwap(testDb);
  } finally {
    after = await fingerprintClone(client).catch(() => before);
    console.log(`clone fingerprint after:  ${JSON.stringify(after)}`);
    await testDb.dropDatabase().catch(() => undefined);
    await client.close();
  }

  const fingerprintUnchanged = JSON.stringify(before) === JSON.stringify(after);
  assert(fingerprintUnchanged, 'clone collection counts are unchanged by the test run');

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
}

void main().catch(async (error) => {
  console.error(error);
  process.exitCode = 1;
});
