// Offline tests for the insert-only executor. No database is contacted: the
// collection handle is always an injected fake, which is exactly how the module
// is designed to be used and tested.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_BATCH_SIZE,
  DEFAULT_BATCH_SIZE,
  EXECUTOR_BLOCKED_CODE,
  INSERT_ONLY_CODE,
  ExecutorBlockedError,
  NotInsertOnlyError,
  allowedCollections,
  assertExecutionPrerequisites,
  validateDocForInsert,
  planInserts,
  chunk,
  isDuplicateKeyError,
  runInserts,
  executeInsertPlan,
} from '../executor.mjs';
import { COLLECTION_POLICY } from '../bridges.mjs';

const ALL_GATES_TRUE = {
  writeGateAllowed: true,
  backupHashVerified: true,
  sourceReadOnlyVerified: true,
  decisionsApproved: true,
  dryRunReviewed: true,
};

test('the allowlist is derived from COLLECTION_POLICY (single source of truth)', () => {
  assert.deepEqual(allowedCollections(), COLLECTION_POLICY.map((p) => p.collection));
  assert.equal(Object.isFrozen(allowedCollections()), true);
});

test('a collection outside the allowlist is refused outright', () => {
  const p = planInserts({ collection: 'examResults', docs: [{ a: 1 }] });
  assert.equal(p.allowed, false);
  assert.match(p.blockedReason, /not in the allowlist/);
  assert.equal(p.toInsert.length, 0);
});

test('planOnly mode plans nothing and blocks writes', () => {
  const p = planInserts({ collection: 'roles', docs: [{ a: 1 }], planOnly: true });
  assert.equal(p.allowed, false);
  assert.match(p.blockedReason, /plan-only/);
  assert.equal(p.total, 1);
});

test('there is no update/replace path: the module cannot express one', () => {
  // The only ACTIONS in the framework are insert/update/skip, and this executor
  // only ever plans inserts. Assert every planned op carries a document.
  const p = planInserts({ collection: 'roles', docs: [{ roleName: 'ADMIN' }] });
  assert.equal(p.toInsert.length, 1);
  assert.equal(typeof p.toInsert[0].doc, 'object');
  // A doc that looks like an update payload (no identity, operator keys) is rejected.
  const bad = validateDocForInsert({ $set: { roleName: 'ADMIN' } });
  assert.equal(bad.ok, false);
});

test('validateDocForInsert rejects prototype-pollution and operator keys', () => {
  // Computed keys create OWN properties; a literal `{__proto__: x}` would set
  // the prototype instead, which is why the checked form matters.
  assert.equal(validateDocForInsert({ ['__proto__']: { x: 1 } }).ok, false);
  assert.equal(validateDocForInsert({ constructor: 1 }).ok, false);
  assert.equal(validateDocForInsert({ prototype: 1 }).ok, false);
  assert.equal(validateDocForInsert({ $inc: { n: 1 } }).ok, false);
  assert.equal(validateDocForInsert({ $where: 'x' }).ok, false);
});

test('validateDocForInsert rejects non-objects and malformed _id', () => {
  for (const bad of [null, undefined, 'doc', 42, [], ['a']]) {
    assert.equal(validateDocForInsert(bad).ok, false, `${JSON.stringify(bad)} must be rejected`);
  }
  assert.equal(validateDocForInsert({ _id: undefined }).ok, false);
  assert.equal(validateDocForInsert({ _id: 'abc' }).ok, true);
  assert.equal(validateDocForInsert({ _id: 7 }).ok, true);
});

test('idempotency: a doc whose _id already exists is SKIPPED, never rewritten', () => {
  const p = planInserts({
    collection: 'roles',
    docs: [{ _id: 'admin' }, { _id: 'student' }],
    existingIds: new Set(['admin']),
  });
  assert.equal(p.toInsert.length, 1);
  assert.equal(p.toInsert[0].doc._id, 'student');
  assert.equal(p.skipped.length, 1);
  assert.match(p.skipped[0].reason, /already has this _id/);
});

test('invalid docs are rejected individually and never silently dropped', () => {
  const p = planInserts({
    collection: 'roles',
    docs: [{ roleName: 'OK' }, { $set: { x: 1 } }],
  });
  assert.equal(p.toInsert.length, 1);
  assert.equal(p.rejected.length, 1);
  assert.equal(p.rejected[0].index, 1);
  assert.ok(p.rejected[0].problems.length > 0);
});

test('the pre-flight gate fails closed on ANY missing prerequisite', () => {
  assert.equal(assertExecutionPrerequisites(ALL_GATES_TRUE), true);
  for (const key of Object.keys(ALL_GATES_TRUE)) {
    const partial = { ...ALL_GATES_TRUE, [key]: false };
    assert.throws(
      () => assertExecutionPrerequisites(partial),
      (e) => e instanceof ExecutorBlockedError && e.code === EXECUTOR_BLOCKED_CODE && e.missing.some((m) => m.includes(key)),
      `${key} must block execution`,
    );
  }
  assert.throws(() => assertExecutionPrerequisites({}), (e) => e instanceof ExecutorBlockedError && e.missing.length === 5);
  // An explicitly false gate must never be treated as "unknown => allow".
  assert.throws(() => assertExecutionPrerequisites({ ...ALL_GATES_TRUE, backupHashVerified: 'yes' }),
    (e) => e instanceof ExecutorBlockedError);
});

test('batching is bounded and rejects out-of-range sizes', () => {
  const items = Array.from({ length: 250 }, (_, i) => i);
  assert.equal(chunk(items, 100).length, 3);
  assert.equal(chunk(items, MAX_BATCH_SIZE).length, 1);
  assert.equal(chunk([], 50).length, 0);
  assert.equal(DEFAULT_BATCH_SIZE, 100);
  for (const bad of [0, -1, 1.5, MAX_BATCH_SIZE + 1, 'all']) {
    assert.throws(() => chunk(items, bad), /batchSize must be an integer/);
  }
});

test('isDuplicateKeyError recognises the real driver shapes', () => {
  assert.equal(isDuplicateKeyError({ code: 11000 }), true);
  assert.equal(isDuplicateKeyError({ codeName: 'DuplicateKey' }), true);
  assert.equal(isDuplicateKeyError(new Error('E11000 duplicate key error')), true);
  assert.equal(isDuplicateKeyError(new Error('connection reset')), false);
  assert.equal(isDuplicateKeyError(null), false);
});

/** Fake collection that records what it was asked to insert. */
const fake = (behaviour) => {
  const calls = [];
  return {
    calls,
    insertMany: async (docs, opts) => {
      calls.push({ docs, opts });
      if (behaviour) return behaviour(docs, calls.length);
      return { insertedCount: docs.length };
    },
  };
};

test('runInserts inserts every doc in bounded batches', async () => {
  const h = fake();
  const docs = Array.from({ length: 7 }, (_, i) => ({ _id: `r${i}` }));
  const s = await runInserts({ collection: 'roles', handle: h, toInsert: docs.map((d, i) => ({ index: i, doc: d })), batchSize: 3 });
  assert.equal(s.inserted, 7);
  assert.equal(s.batchesRun, 3);
  assert.equal(s.aborted, false);
  assert.equal(h.calls.length, 3);
  // ordered:false is required so one duplicate cannot abort the whole batch.
  assert.equal(h.calls[0].opts.ordered, false);
});

test('duplicate-key errors are counted as conflicts and the run CONTINUES', async () => {
  const h = fake((docs, n) => {
    if (n === 1) {
      const e = new Error('E11000 duplicate key');
      e.code = 11000;
      e.writeErrors = [{ code: 11000 }];
      throw e;
    }
    return { insertedCount: docs.length };
  });
  const docs = Array.from({ length: 4 }, (_, i) => ({ _id: `r${i}` }));
  const s = await runInserts({ collection: 'roles', handle: h, toInsert: docs.map((d, i) => ({ index: i, doc: d })), batchSize: 2 });
  assert.equal(s.conflicted, 1);
  assert.equal(s.inserted, 2);
  assert.equal(s.aborted, false);
  assert.equal(s.batchesRun, 2);
});

test('an UNKNOWN driver error aborts immediately and stops before the next batch', async () => {
  let calls = 0;
  const h = fake(() => { calls += 1; throw new Error('connection reset'); });
  const docs = Array.from({ length: 6 }, (_, i) => ({ _id: `r${i}` }));
  const s = await runInserts({ collection: 'roles', handle: h, toInsert: docs.map((d, i) => ({ index: i, doc: d })), batchSize: 2 });
  assert.equal(s.aborted, true);
  assert.match(s.abortedReason, /unexpected driver error/);
  assert.equal(s.stoppedAtBatch, 0);
  assert.equal(calls, 1, 'must not continue after an unexplained failure');
  assert.equal(s.batchesRun, 0);
});

test('a NON-duplicate write error also aborts the run', async () => {
  const h = fake(() => {
    const e = new Error('write error');
    e.writeErrors = [{ code: 11000 }, { code: 9, errmsg: 'unknown field' }];
    throw e;
  });
  const docs = [{ _id: 'a' }, { _id: 'b' }];
  const s = await runInserts({ collection: 'roles', handle: h, toInsert: docs.map((d, i) => ({ index: i, doc: d })), batchSize: 2 });
  assert.equal(s.aborted, true);
  assert.equal(s.conflicted, 1);
  assert.equal(s.failed, 1);
});

test('resume skips already-completed batches', async () => {
  const h = fake();
  const docs = Array.from({ length: 6 }, (_, i) => ({ _id: `r${i}` }));
  const s = await runInserts({
    collection: 'roles', handle: h,
    toInsert: docs.map((d, i) => ({ index: i, doc: d })), batchSize: 2, resumeFrom: 2,
  });
  assert.equal(s.batchesSkippedByResume, 2);
  assert.equal(s.batchesRun, 1);
  assert.equal(s.inserted, 2);
  assert.equal(h.calls.length, 1);
});

test('progress callbacks carry COUNTS ONLY -- never document contents', async () => {
  const seen = [];
  const h = fake();
  const docs = [{ _id: 'secret-person@example.invalid', email: 'secret-person@example.invalid' }];
  await runInserts({
    collection: 'users', handle: h,
    toInsert: docs.map((d, i) => ({ index: i, doc: d })), batchSize: 1,
    onProgress: (p) => seen.push(p),
  });
  assert.equal(seen.length, 1);
  const keys = Object.keys(seen[0]).sort();
  assert.deepEqual(keys, ['batch', 'collection', 'conflicted', 'failed', 'inserted', 'of']);
  assert.equal(JSON.stringify(seen[0]).includes('secret-person'), false);
});

test('a missing collection handle is rejected before any work', async () => {
  await assert.rejects(() => runInserts({ collection: 'roles', handle: null, toInsert: [] }), /collection handle/);
});

test('executeInsertPlan refuses to run when any gate is false', async () => {
  const h = fake();
  await assert.rejects(
    () => executeInsertPlan({
      collection: 'roles', handle: h,
      docs: [{ _id: 'a' }],
      prerequisites: { ...ALL_GATES_TRUE, writeGateAllowed: false },
    }),
    (e) => e instanceof ExecutorBlockedError,
  );
  assert.equal(h.calls.length, 0, 'no write may occur when a gate is false');
});

test('executeInsertPlan runs only when every gate passes', async () => {
  const h = fake();
  const { plan, result } = await executeInsertsWrapper(h);
  assert.equal(plan.toInsert.length, 2);
  assert.equal(result.inserted, 2);
  assert.equal(result.aborted, false);
});

async function executeInsertsWrapper(handle) {
  return executeInsertPlan({
    collection: 'roles', handle, docs: [{ _id: 'a' }, { _id: 'b' }],
    batchSize: 10, prerequisites: ALL_GATES_TRUE,
  });
}

test('executeInsertPlan inserts only the PLANNED set, not the raw doc list', async () => {
  // Regression guard: the wrapper must run plan.toInsert, otherwise validation
  // and idempotency skips would be silently bypassed (the raw docs would be
  // written, re-adding documents the target already has).
  const h = fake();
  const { plan, result } = await executeInsertPlan({
    collection: 'roles', handle: h,
    docs: [{ _id: 'existing' }, { _id: 'new' }],
    batchSize: 10, prerequisites: ALL_GATES_TRUE, existingIds: new Set(['existing']),
  });
  assert.equal(result.inserted, 1, 'only the genuinely new doc is inserted');
  assert.equal(plan.skipped.length, 1);
  assert.equal(plan.rejected.length, 0);
  assert.deepEqual(h.calls[0].docs.map((d) => d._id), ['new']);
});

test('a single rejected doc blocks the whole run rather than being silently dropped', async () => {
  // Fail-closed: invalid input is surfaced to the operator at plan time and
  // execution refuses to proceed. The valid rows are NOT written alongside a
  // bad one -- the plan must be corrected first.
  const h = fake();
  await assert.rejects(
    () => executeInsertPlan({
      collection: 'roles', handle: h,
      docs: [{ _id: 'good' }, { $set: { x: 1 } }],
      batchSize: 10, prerequisites: ALL_GATES_TRUE,
    }),
    (e) => e instanceof NotInsertOnlyError,
  );
  assert.equal(h.calls.length, 0, 'nothing may be written when any doc is invalid');
});

test('executeInsertPlan throws NotInsertOnlyError rather than writing invalid docs', async () => {
  const h = fake();
  await assert.rejects(
    () => executeInsertPlan({
      collection: 'roles', handle: h, docs: [{ $set: { x: 1 } }],
      prerequisites: ALL_GATES_TRUE,
    }),
    (e) => e instanceof NotInsertOnlyError && e.code === INSERT_ONLY_CODE,
  );
  assert.equal(h.calls.length, 0);
});
