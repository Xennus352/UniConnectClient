// Pure offline tests for the REVIEWED UPDATE PATH.
//
// No database, no network, no clock. The tests here prove the properties the
// work order demanded of an update path WITHOUT weakening the insert-only
// executor: allowlisted fields only, verified identity, lossless pre-image
// required (fail-closed), compare-and-swap, idempotency, bounded batches, a
// failure-safe stop, and NO delete path.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allowedUpdateCollections,
  assertUpdatePrerequisites,
  chunkUpdates,
  DEFAULT_UPDATE_BATCH_SIZE,
  MAX_UPDATE_BATCH_SIZE,
  planUpdates,
  preImageStoreCapability,
  PreImageRequiredError,
  runUpdates,
  UpdateBlockedError,
  updateAllowlistSnapshot,
  validateUpdateFields,
} from '../update-executor.mjs';
import { OUTCOME, isUpdatable } from '../reconcile.mjs';

// A fake collection handle. Records every call so a test can prove what was and
// was not attempted. NO real driver is involved.
function fakeHandle({ matchedIds = null } = {}) {
  const calls = [];
  return {
    calls,
    async updateOne(filter, update) {
      calls.push({ filter, update });
      const id = String(filter._id);
      if (matchedIds && !matchedIds.has(id)) return { matchedCount: 0, modifiedCount: 0 };
      return { matchedCount: 1, modifiedCount: 1 };
    },
  };
}

const liveUser = (over = {}) => ({
  _id: 'user-STF007', email: 'ada@example.edu', roleName: 'STAFF',
  isActive: true, failedLoginAttempts: 0, lastLogin: null, ...over,
});

/** A lossless pre-image whose hash is computed over the same document. */
async function losslessPreImage(doc) {
  const { docHash } = await import('../canonical.mjs');
  return { lossless: true, doc, hash: docHash(doc), capturedAt: '2026-10-21T00:00:00.000Z' };
}

const updRecord = (over = {}) => ({
  collection: 'users', key: 'ada@example.edu', outcome: OUTCOME.UPDATE,
  existingId: 'user-STF007', doc: { _id: 'user-STF007', isActive: false }, changedFields: ['isActive'],
  ...over,
});

// ---------------------------------------------------------------------------
// 1. Allowlist: derived from policy, never broader
// ---------------------------------------------------------------------------

test('the update allowlist is derived from the SAME policy as the insert allowlist', () => {
  const cols = allowedUpdateCollections();
  assert.ok(cols.length > 0);
  assert.ok(cols.includes('users'));
  // It is frozen: a caller cannot widen it at runtime.
  assert.ok(Object.isFrozen(cols));
});

test('the allowlist snapshot names only fields that isUpdatable agrees with', () => {
  for (const { collection, fields } of updateAllowlistSnapshot()) {
    for (const f of fields) assert.ok(isUpdatable(collection, f), `${collection}.${f}`);
  }
});

test('validateUpdateFields rejects _id, operator keys and non-allowlisted fields', () => {
  assert.equal(validateUpdateFields('users', ['isActive']).ok, true);
  assert.equal(validateUpdateFields('users', []).ok, false);
  assert.equal(validateUpdateFields('users', ['_id']).ok, false);
  assert.equal(validateUpdateFields('users', ['$set']).ok, false);
  assert.equal(validateUpdateFields('users', ['passwordHash']).ok, false);
  assert.equal(validateUpdateFields('users', ['__proto__']).ok, false);
});

// ---------------------------------------------------------------------------
// 2. Pre-image is REQUIRED and fail-closed
// ---------------------------------------------------------------------------

test('with no pre-image store, an update is refused, not silently attempted', () => {
  const cap = preImageStoreCapability(null);
  assert.equal(cap.available, false);
  assert.match(cap.reason, /pre-image/i);

  const plan = planUpdates({
    collection: 'users',
    records: [updRecord()],
    liveDocsById: new Map([['user-STF007', liveUser()]]),
    preImagesByKey: new Map(), // none captured
  });
  assert.equal(plan.toUpdate.length, 0, 'no update may be executable without a pre-image');
  assert.equal(plan.rejected.length, 1);
  assert.equal(plan.rejected[0].code, 'UPDATE_PRE_IMAGE_REQUIRED');
});

test('a redacted pre-image (lossless !== true) is refused', () => {
  const plan = planUpdates({
    collection: 'users',
    records: [updRecord()],
    liveDocsById: new Map([['user-STF007', liveUser()]]),
    preImagesByKey: new Map([['user-STF007', { lossless: false, doc: {} }]]),
  });
  assert.equal(plan.toUpdate.length, 0);
  assert.equal(plan.rejected[0].reason.includes('lossless'), true);
});

test('a lossless pre-image makes the same update executable', async () => {
  const live = liveUser();
  const plan = planUpdates({
    collection: 'users',
    records: [updRecord()],
    liveDocsById: new Map([['user-STF007', live]]),
    preImagesByKey: new Map([['user-STF007', await losslessPreImage(live)]]),
  });
  assert.equal(plan.toUpdate.length, 1);
  assert.equal(plan.rejected.length, 0);
  assert.deepEqual(plan.toUpdate[0].set, { isActive: false });
  assert.deepEqual(plan.toUpdate[0].filter, { _id: 'user-STF007' });
});

// ---------------------------------------------------------------------------
// 3. Updates are $set only, never a whole-document replace, never a delete
// ---------------------------------------------------------------------------

test('an executable update carries only a $set of named fields and no delete operator', async () => {
  const live = liveUser();
  const plan = planUpdates({
    collection: 'users',
    records: [updRecord({ changedFields: ['isActive', 'lastLogin'], doc: { _id: 'user-STF007', isActive: false, lastLogin: '2026-01-01T00:00:00.000Z' } })],
    liveDocsById: new Map([['user-STF007', live]]),
    preImagesByKey: new Map([['user-STF007', await losslessPreImage(live)]]),
  });
  const op = plan.toUpdate[0];
  assert.deepEqual(Object.keys(op.set).sort(), ['isActive', 'lastLogin']);
  assert.ok(!('email' in op.set), 'unchanged fields are not rewritten');
});

test('the module exposes no delete function', async () => {
  const mod = await import('../update-executor.mjs');
  const names = Object.keys(mod);
  assert.ok(!names.some((n) => /delete|remove|drop/i.test(n)), `unexpected delete surface: ${names}`);
});

// ---------------------------------------------------------------------------
// 4. Identity is required
// ---------------------------------------------------------------------------

test('an update with no verified identity is rejected', () => {
  const plan = planUpdates({
    collection: 'users',
    records: [updRecord({ existingId: null })],
    liveDocsById: new Map(),
    preImagesByKey: new Map(),
  });
  assert.equal(plan.toUpdate.length, 0);
  assert.match(plan.rejected[0].reason, /no verified identity/);
});

test('two update proposals for one identity are rejected as a double-write', async () => {
  const live = liveUser();
  const plan = planUpdates({
    collection: 'users',
    records: [updRecord(), updRecord()],
    liveDocsById: new Map([['user-STF007', live]]),
    preImagesByKey: new Map([['user-STF007', await losslessPreImage(live)]]),
  });
  assert.equal(plan.toUpdate.length, 1);
  assert.equal(plan.rejected.length, 1);
  assert.match(plan.rejected[0].reason, /duplicate update proposal/);
});

// ---------------------------------------------------------------------------
// 5. Idempotency
// ---------------------------------------------------------------------------

test('an update whose values are already present is skipped, not re-applied', () => {
  // The live doc already has isActive:false, matching the proposal.
  const live = liveUser({ isActive: false });
  const plan = planUpdates({
    collection: 'users',
    records: [updRecord()],
    liveDocsById: new Map([['user-STF007', live]]),
    preImagesByKey: new Map([['user-STF007', { lossless: true, doc: live, hash: 'x' }]]),
  });
  assert.equal(plan.toUpdate.length, 0);
  assert.equal(plan.skipped.length, 1);
  assert.match(plan.skipped[0].reason, /already holds/);
});

test('a re-run over the post-state produces zero updates', async () => {
  const live = liveUser();
  const plan = planUpdates({
    collection: 'users',
    records: [updRecord()],
    liveDocsById: new Map([['user-STF007', live]]),
    preImagesByKey: new Map([['user-STF007', await losslessPreImage(live)]]),
  });
  assert.equal(plan.toUpdate.length, 1);
  // Simulate applying it: the doc now has isActive:false.
  const after = liveUser({ isActive: false });
  const rerun = planUpdates({
    collection: 'users',
    records: [updRecord()],
    liveDocsById: new Map([['user-STF007', after]]),
    preImagesByKey: new Map([['user-STF007', await losslessPreImage(after)]]),
  });
  assert.equal(rerun.toUpdate.length, 0);
  assert.equal(rerun.skipped.length, 1);
});

// ---------------------------------------------------------------------------
// 6. Compare-and-swap + failure-safe stop
// ---------------------------------------------------------------------------

test('runUpdates refuses to run without a compare-and-swap verifier', async () => {
  const handle = fakeHandle();
  await assert.rejects(
    () => runUpdates({
      collection: 'users',
      handle,
      toUpdate: [{ id: 'u', filter: { _id: 'u' }, set: { isActive: false } }],
      verifyPreImage: async () => true,
    }),
    /compare-and-swap verifier is required/,
  );
});

test('runUpdates refuses to run without a pre-image verifier', async () => {
  // The recovery data must be proven present and intact IMMEDIATELY before each
  // write. Without a verifier the update is not recoverable, so it is refused.
  const handle = fakeHandle();
  await assert.rejects(
    () => runUpdates({
      collection: 'users',
      handle,
      toUpdate: [{ id: 'u', filter: { _id: 'u' }, set: { isActive: false } }],
      verifyCas: async () => true,
    }),
    /pre-image verifier is required/,
  );
});

test('a failed pre-image verification stops the run before the write', async () => {
  const handle = fakeHandle();
  const summary = await runUpdates({
    collection: 'users',
    handle,
    toUpdate: [{ id: 'u1', filter: { _id: 'u1' }, set: { isActive: false }, preHash: 'h', preImageHash: 'ph' }],
    verifyCas: async () => true,
    verifyPreImage: async () => false,
  });
  assert.equal(summary.updated, 0);
  assert.equal(summary.aborted, true);
  assert.match(summary.abortedReason, /pre-image verification failed/);
  assert.equal(handle.calls.length, 0, 'no write may be attempted without proven recovery data');
});

test('the pre-image is verified for EVERY update, not only the first', async () => {
  const handle = fakeHandle();
  const verified = [];
  const summary = await runUpdates({
    collection: 'users',
    handle,
    toUpdate: [1, 2, 3].map((n) => ({
      id: `u${n}`, filter: { _id: `u${n}` }, set: { isActive: false }, preHash: 'h', preImageHash: 'ph',
    })),
    verifyCas: async () => true,
    verifyPreImage: async (collection, id) => { verified.push(id); return true; },
  });
  assert.equal(summary.updated, 3);
  assert.deepEqual(verified, ['u1', 'u2', 'u3'], 'each update must verify its own recovery data');
});

test('a failed compare-and-swap stops the run before the write', async () => {
  const handle = fakeHandle();
  const summary = await runUpdates({
    collection: 'users',
    handle,
    toUpdate: [{ id: 'u1', filter: { _id: 'u1' }, set: { isActive: false }, preHash: 'h' }],
    verifyCas: async () => false,
    verifyPreImage: async () => true,
  });
  assert.equal(summary.updated, 0);
  assert.equal(summary.aborted, true);
  assert.match(summary.abortedReason, /compare-and-swap failed/);
  assert.equal(handle.calls.length, 0, 'no write may be attempted after a failed CAS');
});

test('an interrupted batch reports how far it got and never continues past a failure', async () => {
  let calls = 0;
  const handle = {
    calls: [],
    async updateOne(filter, update) {
      this.calls.push({ filter, update });
      calls += 1;
      if (calls === 2) { const e = new Error('boom'); e.code = 1234; throw e; }
      return { matchedCount: 1, modifiedCount: 1 };
    },
  };
  const ops = [1, 2, 3].map((n) => ({ id: `u${n}`, filter: { _id: `u${n}` }, set: { isActive: false }, preHash: 'h' }));
  const summary = await runUpdates({
    collection: 'users',
    handle,
    toUpdate: ops,
    verifyCas: async () => true,
    verifyPreImage: async () => true,
  });
  assert.equal(summary.updated, 1, 'the first update succeeded');
  assert.equal(summary.failed, 1);
  assert.equal(summary.aborted, true);
  assert.equal(handle.calls.length, 2, 'the third update must never be attempted');
});

test('resumeFrom skips already-completed batches', async () => {
  const handle = fakeHandle();
  const ops = [1, 2, 3, 4].map((n) => ({ id: `u${n}`, filter: { _id: `u${n}` }, set: { isActive: false }, preHash: 'h' }));
  const summary = await runUpdates({
    collection: 'users',
    handle,
    toUpdate: ops,
    batchSize: 2,
    resumeFrom: 1,
    verifyCas: async () => true,
    verifyPreImage: async () => true,
  });
  assert.equal(summary.batchesSkippedByResume, 1);
  assert.equal(summary.batchesRun, 1);
  assert.equal(handle.calls.length, 2);
});

// ---------------------------------------------------------------------------
// 7. Bounded batches
// ---------------------------------------------------------------------------

test('chunkUpdates enforces the hard batch ceiling', () => {
  assert.throws(() => chunkUpdates([1, 2, 3], MAX_UPDATE_BATCH_SIZE + 1), /batchSize must be an integer/);
  assert.throws(() => chunkUpdates([1, 2, 3], 0), /batchSize must be an integer/);
  const batches = chunkUpdates([1, 2, 3, 4, 5], 2);
  assert.deepEqual(batches.map((b) => b.length), [2, 2, 1]);
  assert.equal(DEFAULT_UPDATE_BATCH_SIZE, 100);
});

// ---------------------------------------------------------------------------
// 8. The update gate is STRICTER than the insert gate
// ---------------------------------------------------------------------------

test('the update gate requires a pre-image store and a live read, unlike the insert gate', () => {
  const base = {
    writeGateAllowed: true, backupHashVerified: true, sourceReadOnlyVerified: true,
    decisionsApproved: true, dryRunReviewed: true,
  };
  // Without the two extra update prerequisites it must throw.
  assert.throws(() => assertUpdatePrerequisites(base), UpdateBlockedError);
  assert.throws(() => assertUpdatePrerequisites(base), /preImageStoreAvailable is not true/);
  assert.throws(() => assertUpdatePrerequisites(base), /liveDocsRead is not true/);
  // With them it passes.
  assert.equal(assertUpdatePrerequisites({ ...base, preImageStoreAvailable: true, liveDocsRead: true }), true);
});

test('every update prerequisite must be explicitly true, not merely present', () => {
  assert.throws(() => assertUpdatePrerequisites({
    writeGateAllowed: 'yes', backupHashVerified: true, sourceReadOnlyVerified: true,
    decisionsApproved: true, dryRunReviewed: true, preImageStoreAvailable: true, liveDocsRead: true,
  }), /writeGateAllowed is not true/);
});

// ---------------------------------------------------------------------------
// 9. planOnly and out-of-policy collections are never executable
// ---------------------------------------------------------------------------

test('planOnly refuses to authorise any write', () => {
  const plan = planUpdates({
    collection: 'users', records: [updRecord()], liveDocsById: new Map(), preImagesByKey: new Map(), planOnly: true,
  });
  assert.equal(plan.allowed, false);
  assert.equal(plan.toUpdate.length, 0);
  assert.match(plan.blockedReason, /plan-only/);
});

test('a collection outside policy can never be updated', () => {
  const plan = planUpdates({ collection: 'secrets', records: [updRecord()], liveDocsById: new Map(), preImagesByKey: new Map() });
  assert.equal(plan.allowed, false);
  assert.equal(plan.toUpdate.length, 0);
});

// ---------------------------------------------------------------------------
// 10. Rollback precondition: the pre-image is what makes recovery possible
// ---------------------------------------------------------------------------

test('every executable update carries a pre-image hash that a rollback would need', async () => {
  const live = liveUser();
  const pre = await losslessPreImage(live);
  const plan = planUpdates({
    collection: 'users',
    records: [updRecord()],
    liveDocsById: new Map([['user-STF007', live]]),
    preImagesByKey: new Map([['user-STF007', pre]]),
  });
  const op = plan.toUpdate[0];
  assert.equal(op.preImageHash, pre.hash, 'the op records the pre-image it was planned against');
  assert.ok(op.preHash, 'and the CAS token for the live document');
  assert.equal(op.preImageHash, op.preHash, 'both hashes describe the same unmodified document');
});

test('PreImageRequiredError names the missing store so the operator can act', () => {
  const err = new PreImageRequiredError('no store');
  assert.equal(err.code, 'UPDATE_PRE_IMAGE_REQUIRED');
  assert.match(err.message, /no store/);
});

// ---------------------------------------------------------------------------
// 11. Isolation: the insert-only executor is NOT weakened by this module
// ---------------------------------------------------------------------------

test('the insert-only executor still has no update surface and never gains one', async () => {
  const insertMod = await import('../executor.mjs');
  // The insert module must not re-export anything from the update path.
  for (const name of Object.keys(insertMod)) {
    assert.ok(!/update/i.test(name), `executor.mjs unexpectedly exposes ${name}`);
  }
  // Its own guards are intact, and there is no update/replace entry point.
  assert.ok(insertMod.NotInsertOnlyError);
  for (const forbidden of ['updateOne', 'planUpdates', 'runUpdates', 'replaceOne', 'deleteOne']) {
    assert.equal(insertMod[forbidden], undefined, `executor.mjs must not expose ${forbidden}`);
  }
});

test('the update path imports no insert executor and cannot insert', async () => {
  const mod = await import('../update-executor.mjs');
  assert.ok(!Object.keys(mod).some((n) => /insert/i.test(n)), 'update-executor must not expose an insert');
  // Its run function only ever calls updateOne; the fake handle proves no
  // insertMany is reachable.
  const handle = { calls: [], async updateOne() { this.calls.push('u'); return { matchedCount: 1, modifiedCount: 1 }; } };
  const summary = await runUpdates({
    collection: 'users', handle,
    toUpdate: [{ id: 'u', filter: { _id: 'u' }, set: { isActive: false }, preHash: 'h' }],
    verifyCas: async () => true,
    verifyPreImage: async () => true,
  });
  assert.equal(summary.updated, 1);
  assert.deepEqual(handle.calls, ['u']);
});
