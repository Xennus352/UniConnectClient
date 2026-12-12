// ============================================================================
// lib/generation/mutation-lease.test.ts
//
// Phase 2G.33 regression tests for generation-level mutation ownership.
//
// Runs only against a freshly created uniconnect_phase2g33_test_* database.
// The real uniconnect_clone database is opened read-only only to fingerprint
// the collections that must not change.
// ============================================================================

import { readFileSync, readdirSync } from 'node:fs';
import { MongoClient, type Db, type Document } from 'mongodb';
import {
  acquireGenerationMutationLease,
  isGenerationMutationLocked,
  readGenerationMutationState,
  withGenerationMutation,
} from './mutation-lease.ts';
import {
  assertIsolatedGenerationDbName,
  ensureGenerationIndexes,
  isIsolatedGenerationDbName,
} from './indexes.ts';
import { MongoGenerationJobRepository } from './job-repository.ts';
import type { GenerationDoc } from './worker.ts';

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

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const URI =
  process.env.MONGODB_URI ||
  'mongodb://uniconnect:uniconnect@localhost:27017/?authSource=admin';
const TEST_DB = `uniconnect_phase2g33_test_${Date.now().toString(36)}_${Math.random()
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

function generationDoc(id: string, overrides: Partial<GenerationDoc> = {}): GenerationDoc {
  return {
    _id: id,
    termId: 'term-lease-test',
    generatedByStaffId: 'staff-1',
    generatedByRole: 'hod',
    status: 'COMPLETED',
    generationAttemptId: 'attempt-1',
    leaseExpiresAt: null,
    draftRevision: 2,
    createdAt: new Date(),
    scope: null,
    scopeJson: null,
    ...overrides,
  };
}

type StringIdDoc = Document & { _id: string };

async function insertGeneration(
  db: Db,
  id: string,
  overrides: Partial<GenerationDoc> = {},
): Promise<void> {
  await db
    .collection<StringIdDoc>('generationSessions')
    .insertOne(generationDoc(id, overrides) as StringIdDoc);
}

async function testRevisionAndFence(db: Db): Promise<void> {
  await insertGeneration(db, 'g-edit');
  const before = await readGenerationMutationState(db, 'g-edit');
  assertEqual(before.revision, 2, 'fixture starts at revision 2');
  assertEqual(before.fence, 0, 'fixture starts without a mutation fence');

  const first = await acquireGenerationMutationLease(db, { generationId: 'g-edit', kind: 'EDIT' });
  assert(first.ok, 'first edit acquires the lease');
  if (!first.ok) return;
  assertEqual(first.lease.fence, 1, 'first acquisition increments the fence to 1');
  assertEqual(first.lease.generation.draftRevision, 3, 'edit acquisition bumps revision exactly once');
  assert(await isGenerationMutationLocked(db, 'g-edit'), 'live lease is visible to generation endpoints');
  assert(await first.lease.release(), 'owner releases its own lease');

  const second = await acquireGenerationMutationLease(db, { generationId: 'g-edit', kind: 'EDIT' });
  assert(second.ok, 'second edit acquires after release');
  if (!second.ok) return;
  assertEqual(second.lease.fence, 2, 'second acquisition increments the fence to 2');
  assertEqual(second.lease.generation.draftRevision, 4, 'second edit bumps revision to 4');
  await second.lease.release();

  const after = await readGenerationMutationState(db, 'g-edit');
  assertEqual(after.revision, 4, 'revision remains after both edits');
  assertEqual(after.leaseOwner, null, 'release clears the owner');
}

async function testLiveLeaseBlocksConcurrentOperations(db: Db): Promise<void> {
  await insertGeneration(db, 'g-block');
  const entered = deferred();
  const gate = deferred();

  const edit = withGenerationMutation(
    db,
    { generationId: 'g-block', kind: 'EDIT' },
    async () => {
      entered.resolve();
      await gate.promise;
      return 'edit-done';
    },
  );

  await entered.promise;
  assert(await isGenerationMutationLocked(db, 'g-block'), 'blocked edit holds a live lease');

  const concurrentEdit = await acquireGenerationMutationLease(db, {
    generationId: 'g-block',
    kind: 'EDIT',
  });
  assert(!concurrentEdit.ok && concurrentEdit.reason === 'locked', 'concurrent edit is rejected');

  const concurrentPublish = await acquireGenerationMutationLease(db, {
    generationId: 'g-block',
    kind: 'PUBLISH',
  });
  assert(
    !concurrentPublish.ok && concurrentPublish.reason === 'locked',
    'publish is rejected while an edit owns the generation',
  );

  const stateDuring = await readGenerationMutationState(db, 'g-block');
  assertEqual(stateDuring.revision, 3, 'rejected operations do not bump the revision again');

  gate.resolve();
  const result = await edit;
  assert(result.ok, 'blocked edit completes after release');
  assert(!(await isGenerationMutationLocked(db, 'g-block')), 'lease is cleared after completion');
}

async function testPublishOwnershipBlocksEdit(db: Db): Promise<void> {
  await insertGeneration(db, 'g-publish-block');
  const entered = deferred();
  const gate = deferred();

  const publish = withGenerationMutation(
    db,
    { generationId: 'g-publish-block', kind: 'PUBLISH' },
    async () => {
      entered.resolve();
      await gate.promise;
      return 'publish-done';
    },
  );

  await entered.promise;
  const edit = await acquireGenerationMutationLease(db, {
    generationId: 'g-publish-block',
    kind: 'EDIT',
  });
  assert(!edit.ok && edit.reason === 'locked', 'edit is rejected while publish owns the generation');

  const state = await readGenerationMutationState(db, 'g-publish-block');
  assertEqual(state.revision, 2, 'publish ownership does not bump the draft revision');

  gate.resolve();
  const result = await publish;
  assert(result.ok, 'publish ownership completes normally');
}

async function testTwoPublishesAreExclusive(db: Db): Promise<void> {
  await insertGeneration(db, 'g-two-publish');
  const entered = deferred();
  const gate = deferred();

  const first = withGenerationMutation(
    db,
    { generationId: 'g-two-publish', kind: 'PUBLISH' },
    async () => {
      entered.resolve();
      await gate.promise;
      return 'first';
    },
  );

  await entered.promise;
  const second = await acquireGenerationMutationLease(db, {
    generationId: 'g-two-publish',
    kind: 'PUBLISH',
  });
  assert(!second.ok && second.reason === 'locked', 'second publish is rejected');

  gate.resolve();
  assert((await first).ok, 'first publish completes');
}

async function testExpiryTakeoverAndStaleOwner(db: Db): Promise<void> {
  await insertGeneration(db, 'g-expiry', { draftRevision: 0 });
  const stale = await acquireGenerationMutationLease(db, {
    generationId: 'g-expiry',
    kind: 'EDIT',
    leaseMs: 40,
  });
  assert(stale.ok, 'stale owner acquires a short lease');
  if (!stale.ok) return;

  await sleep(90);
  const takeover = await acquireGenerationMutationLease(db, {
    generationId: 'g-expiry',
    kind: 'EDIT',
  });
  assert(takeover.ok, 'new owner acquires after expiry');
  if (!takeover.ok) return;
  assertEqual(takeover.lease.fence, 2, 'takeover increments the fence');
  assertEqual(takeover.lease.generation.draftRevision, 2, 'takeover edit bumps revision once');

  assert(!(await stale.lease.assertOwned()), 'stale owner detects that its fence is gone');
  assert(!(await stale.lease.release()), 'stale owner cannot release the new lease');

  const state = await readGenerationMutationState(db, 'g-expiry');
  assertEqual(state.leaseOwner, takeover.lease.token, 'new owner remains the lease owner');

  // A stale owner must re-check before writing. This is the exact guard used by
  // the schedule routes; the write below must not happen.
  if (await stale.lease.assertOwned()) {
    await db.collection<StringIdDoc>('classSchedules').insertOne({
      _id: 'stale-row',
      generationId: 'g-expiry',
      manualMutationFence: stale.lease.fence,
    });
  }
  assertEqual(
    await db.collection<StringIdDoc>('classSchedules').countDocuments({ _id: 'stale-row' }),
    0,
    'stale owner cannot write after losing the fence',
  );

  await takeover.lease.release();
}

async function testCrashRecoveryAfterExpiry(db: Db): Promise<void> {
  await insertGeneration(db, 'g-crash', { draftRevision: 0 });
  const crashed = await acquireGenerationMutationLease(db, {
    generationId: 'g-crash',
    kind: 'EDIT',
    leaseMs: 40,
  });
  assert(crashed.ok, 'simulated process acquires a lease');
  if (!crashed.ok) return;
  // Deliberately never release: simulate a process crash.
  await sleep(90);

  const retry = await acquireGenerationMutationLease(db, {
    generationId: 'g-crash',
    kind: 'EDIT',
  });
  assert(retry.ok, 'retry can acquire after a crashed owner lease expires');
  if (!retry.ok) return;
  assertEqual(retry.lease.fence, 2, 'crash recovery advances the fence');
  assertEqual(retry.lease.generation.draftRevision, 2, 'retry bumps revision exactly once');
  await retry.lease.release();

  const state = await readGenerationMutationState(db, 'g-crash');
  assertEqual(state.leaseOwner, null, 'retry leaves no stuck lock');
}

async function testCompensationAfterCallbackFailure(db: Db): Promise<void> {
  await insertGeneration(db, 'g-compensate', { draftRevision: 0 });
  let rowWritten = false;
  let result: Awaited<ReturnType<typeof withGenerationMutation>> | null = null;

  try {
    result = await withGenerationMutation(
      db,
      { generationId: 'g-compensate', kind: 'EDIT' },
      async (lease) => {
        await db.collection<StringIdDoc>('classSchedules').insertOne({
          _id: 'partial-row',
          generationId: 'g-compensate',
          manualMutationFence: lease.fence,
        });
        rowWritten = true;
        throw new Error('simulated crash after row write');
      },
      async (lease) => {
        await db.collection<StringIdDoc>('classSchedules').deleteOne({
          _id: 'partial-row',
          manualMutationFence: lease.fence,
        });
      },
    );
  } catch {
    // Expected: the callback error is propagated after compensation.
  }

  assert(rowWritten, 'callback wrote a partial row');
  assertEqual(result, null, 'callback failure does not return a success result');
  assertEqual(
    await db.collection<StringIdDoc>('classSchedules').countDocuments({ _id: 'partial-row' }),
    0,
    'compensation removes the partial row',
  );
  const state = await readGenerationMutationState(db, 'g-compensate');
  assertEqual(state.revision, 1, 'failed edit still consumed exactly one revision');
  assertEqual(state.leaseOwner, null, 'failed edit releases its lease');
}

async function testFenceLossAfterWriteCompensates(db: Db): Promise<void> {
  await insertGeneration(db, 'g-late-loss', { draftRevision: 0 });
  const inserted = deferred();
  const gate = deferred();

  const stale = withGenerationMutation(
    db,
    { generationId: 'g-late-loss', kind: 'EDIT', leaseMs: 40 },
    async (lease) => {
      await db.collection<StringIdDoc>('classSchedules').insertOne({
        _id: 'late-row',
        generationId: 'g-late-loss',
        manualMutationFence: lease.fence,
      });
      inserted.resolve();
      await gate.promise;
      return 'stale-success';
    },
    async (lease) => {
      await db.collection<StringIdDoc>('classSchedules').deleteOne({
        _id: 'late-row',
        manualMutationFence: lease.fence,
      });
    },
    { heartbeatMs: 1_000_000, leaseMs: 40 },
  );

  await inserted.promise;
  await sleep(90);
  const takeover = await acquireGenerationMutationLease(db, {
    generationId: 'g-late-loss',
    kind: 'EDIT',
  });
  assert(takeover.ok, 'new owner takes over after the write');
  if (!takeover.ok) return;

  gate.resolve();
  const result = await stale;
  assert(!result.ok && result.reason === 'fence_lost', 'post-write fence loss is reported');
  assertEqual(
    await db.collection<StringIdDoc>('classSchedules').countDocuments({ _id: 'late-row' }),
    0,
    'post-write compensation removes the stale row',
  );

  const state = await readGenerationMutationState(db, 'g-late-loss');
  assertEqual(state.leaseOwner, takeover.lease.token, 'stale release did not clear the new owner');
  await takeover.lease.release();
}

async function testReentrantEditKeepsOwnLock(db: Db): Promise<void> {
  await insertGeneration(db, 'g-reentrant', { draftRevision: 0 });
  const lock = await acquireGenerationMutationLease(db, {
    generationId: 'g-reentrant',
    kind: 'EDIT',
    owner: 'user-a',
    leaseMs: 60_000,
  });
  assert(lock.ok, 'editor acquires the editing lock');
  if (!lock.ok) return;

  // The UI lock and the mutation lease are the same document. A mutation by the
  // same user must join the lock, not be rejected by it.
  const joined = await withGenerationMutation(
    db,
    { generationId: 'g-reentrant', kind: 'EDIT', reentrantOwner: 'user-a' },
    async (lease) => {
      assert(await lease.assertOwned(), 'reentrant operation owns the joined lease');
      return 'joined';
    },
  );
  assert(joined.ok, 'the lock owner can mutate under its own lock');
  if (joined.ok) assertEqual(joined.value, 'joined', 'reentrant callback result is returned');

  const state = await readGenerationMutationState(db, 'g-reentrant');
  assertEqual(state.leaseOwner, 'user-a', 'reentrant mutation keeps the editing lock');
  assertEqual(state.revision, 2, 'lock acquisition + reentrant edit bump revision twice');
  assertEqual(state.fence, 2, 'reentrant edit advances the fence');

  const other = await withGenerationMutation(
    db,
    { generationId: 'g-reentrant', kind: 'EDIT', reentrantOwner: 'user-b' },
    async () => 'should-not-run',
  );
  assert(!other.ok && other.reason === 'locked', 'a different user cannot join the lock');

  // With no live lock, the reentrant option behaves like a normal acquisition
  // and releases at the end.
  await db.collection<StringIdDoc>('generationSessions').updateOne(
    { _id: 'g-reentrant' } as never,
    {
      $set: {
        mutationLeaseOwner: null,
        mutationLeaseKind: null,
        mutationLeaseExpiresAt: null,
      },
    } as never,
  );
  const fresh = await withGenerationMutation(
    db,
    { generationId: 'g-reentrant', kind: 'EDIT', reentrantOwner: 'user-a' },
    async () => 'fresh',
  );
  assert(fresh.ok, 'reentrant option still acquires a free lease');
  const after = await readGenerationMutationState(db, 'g-reentrant');
  assertEqual(after.leaseOwner, null, 'a free lease acquired for one operation is released');
}

async function testActiveJobUniqueness(db: Db): Promise<void> {
  const repo = new MongoGenerationJobRepository(db);
  const job = await repo.ensureJob({
    generationId: 'g-job-unique',
    termId: 'term-lease-test',
    jobSequence: 1,
    maxRetries: 1,
  });
  assertEqual(job.activeKey, 'g-job-unique', 'new active job carries the activeKey');

  let duplicateRejected = false;
  try {
    await db.collection<StringIdDoc>('generationJobs').insertOne({
      _id: 'g-job-unique:2',
      generationId: 'g-job-unique',
      termId: 'term-lease-test',
      jobSequence: 2,
      activeKey: 'g-job-unique',
      status: 'PENDING',
      availableAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  } catch (error) {
    duplicateRejected = (error as { code?: number }).code === 11000;
  }
  assert(duplicateRejected, 'partial unique index rejects a second active job');

  const claimed = await repo.claimNext({ workerId: 'worker-1' });
  assertEqual(claimed?._id, job._id, 'job can be claimed');
  if (!claimed) return;
  const completed = await repo.completeJob({ jobId: claimed._id, workerId: 'worker-1' });
  assert(completed.ok, 'job completes');
  const terminal = await db.collection<StringIdDoc>('generationJobs').findOne({ _id: job._id });
  assertEqual(terminal?.activeKey, undefined, 'terminal job removes activeKey');

  const next = await repo.ensureJob({
    generationId: 'g-job-unique',
    termId: 'term-lease-test',
    jobSequence: 2,
    maxRetries: 1,
  });
  assertEqual(next.jobSequence, 2, 'a new active job is allowed after the previous job is terminal');
}

async function testIndexDefinitions(db: Db): Promise<void> {
  await ensureGenerationIndexes(db);
  const indexes = await db.collection<StringIdDoc>('generationJobs').indexes();
  const active = indexes.find((index) => index.name === 'generationJobs_activeKey_unique');
  assert(!!active, 'activeKey unique index exists');
  assertEqual(active?.unique, true, 'activeKey index is unique');
  assertEqual(
    (active?.partialFilterExpression as { activeKey?: { $exists?: boolean } } | undefined)
      ?.activeKey?.$exists,
    true,
    'activeKey index is partial on activeKey existence',
  );
}

function testNoRouteBypassesTheLease(): void {
  const files = [
    'app/api/schedules/route.ts',
    'app/api/schedules/[scheduleId]/route.ts',
    'app/api/generations/[generationId]/route.ts',
  ];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert(text.includes('withGenerationMutation'), `${file} uses the generation mutation lease`);
    assert(!text.includes('markDraftEdited('), `${file} does not bump the revision independently`);
  }

  const publishService = readFileSync('lib/generation/publish-service.ts', 'utf8');
  assert(
    publishService.includes('acquireGenerationMutationLease'),
    'publish acquires the generation mutation lease',
  );
  assert(
    publishService.includes('mutationFence: generationLease.fence'),
    'publish promotion is fenced on the mutation owner',
  );

  // The dispatcher must stay an opt-in process. An accidental route import
  // would run the solver inside request handling again.
  const routeFiles: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) routeFiles.push(path);
    }
  };
  walk('app/api');
  const forbidden = /generation-dispatcher|dispatcher-runtime|runDispatcherLoop|createDispatcherDeps/;
  for (const file of routeFiles) {
    assert(!forbidden.test(readFileSync(file, 'utf8')), `${file} does not import the dispatcher`);
  }
  const dispatcherEntry = readFileSync('scripts/generation-dispatcher.ts', 'utf8');
  assert(
    dispatcherEntry.includes("from '../lib/generation/dispatcher-runtime.ts'"),
    'the opt-in dispatcher script is the composition root',
  );
}

async function main(): Promise<void> {
  assert(isIsolatedGenerationDbName(TEST_DB), 'test database name is isolated');
  assertIsolatedGenerationDbName(TEST_DB);
  assert(!isIsolatedGenerationDbName(CLONE_DB), 'clone database is never accepted as a test target');

  const client = new MongoClient(URI);
  await client.connect();
  const db = client.db(TEST_DB);
  const before = await fingerprintClone(client);

  try {
    await ensureGenerationIndexes(db);
    await testRevisionAndFence(db);
    await testLiveLeaseBlocksConcurrentOperations(db);
    await testPublishOwnershipBlocksEdit(db);
    await testTwoPublishesAreExclusive(db);
    await testExpiryTakeoverAndStaleOwner(db);
    await testCrashRecoveryAfterExpiry(db);
    await testCompensationAfterCallbackFailure(db);
    await testFenceLossAfterWriteCompensates(db);
    await testReentrantEditKeepsOwnLock(db);
    await testActiveJobUniqueness(db);
    await testIndexDefinitions(db);
    testNoRouteBypassesTheLease();
  } finally {
    const after = await fingerprintClone(client);
    assertEqual(after, before, 'clone fingerprint is unchanged');
    if (isIsolatedGenerationDbName(TEST_DB)) {
      await db.dropDatabase();
    }
    await client.close();
  }

  console.log(`${passes} passed, ${failures} failed`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
