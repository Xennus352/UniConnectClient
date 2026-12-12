// ============================================================================
// END-TO-END: the real adapter + the real executors, on a DISPOSABLE database.
//
// This is the integration the framework was missing: reviewed plans executed
// through `openTargetWritable` against a real MongoDB, never against
// `uniconnect`. It proves insertion, duplicate handling, interrupted runs,
// compare-and-swap, lossless pre-image recovery and idempotent re-runs.
//
// DESTRUCTIVE-TEST GUARD: this suite DROPS the test database, creates
// collections and inserts documents. It refuses to run unless the target is an
// explicitly isolated disposable test server -- the live application
// instance, the migration clone and the recovery verification instance are
// refused by PORT and by resolved SERVER IDENTITY, so a renamed database does
// not make them acceptable. See ../test-target-guard.mjs; the guard runs
// BEFORE the first write or drop.
//
// The suite SKIPS when no MONGODB_URI is configured. When a MONGODB_URI IS
// configured but is not an approved disposable target, the guard REFUSES
// loudly (non-zero exit) instead of skipping.
// ============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';

import { openTargetWritable } from '../target.mjs';
import { targetIdentity } from '../config.mjs';
import { planInserts, runInserts } from '../executor.mjs';
import { planUpdates, runUpdates } from '../update-executor.mjs';
import { createPreImageStore } from '../pre-image-store.mjs';
import { docHash } from '../canonical.mjs';
import { OUTCOME } from '../reconcile.mjs';
import { assertDisposableTestTarget } from '../test-target-guard.mjs';

const URI = process.env.MONGODB_URI || '';
const TEST_DB = 'uniconnect_migration_executor_test';
const TOKEN = 'integration-test-token';
const ATTESTATION = 'integration-test-attestation';
const haveMongo = Boolean(URI);
const opts = { skip: haveMongo ? false : 'MONGODB_URI is not set; this test needs a real MongoDB' };

// Fail-closed, BEFORE the first database write or drop.
if (haveMongo) {
  await assertDisposableTestTarget({
    uri: URI,
    dbName: TEST_DB,
    label: 'adapter-integration.test.mjs',
  });
}

function testUri(dbName) {
  const m = /^([a-zA-Z0-9+.-]+:\/\/[^/]*)(\/[^?]*)?(\?.*)?$/.exec(URI);
  return m ? `${m[1]}/${dbName}${m[3] || ''}` : URI;
}

function config() {
  const base = {
    targetUri: testUri(TEST_DB),
    targetDbName: TEST_DB,
    writesRequested: true,
    cloneToken: TOKEN,
    cloneAttestationRef: ATTESTATION,
    allowedTargetIds: [],
    backupHashVerified: true,
    decisionsApproved: true,
    dryRunReviewed: true,
  };
  const identity = targetIdentity(base);
  base.allowedTargetIds = [identity.normalized];
  return base;
}

async function withDb(fn) {
  const client = new MongoClient(URI, { maxPoolSize: 2, serverSelectionTimeoutMS: 8000 });
  await client.connect();
  const db = client.db(TEST_DB);
  const dir = `${process.env.MIGRATION_TEST_TMP || 'D:/OpenCode/tmp/opencode'}/pre-image-it-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    await db.dropDatabase();
    const identity = targetIdentity(config());
    await db.collection('_migration_meta').insertOne({
      _id: 'clone-identity', clone: true, token: TOKEN, identity: identity.normalized,
    });
    return await fn(db, dir);
  } finally {
    await db.dropDatabase().catch(() => {});
    await client.close().catch(() => {});
    const fs = await import('node:fs');
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

const userDoc = (id, over = {}) => ({
  _id: id, email: `${id}@example.edu`, roleName: 'STAFF', isActive: true,
  failedLoginAttempts: 0, lastLogin: null, ...over,
});

test('insert: a reviewed batch is written, and a re-run is idempotent', opts, async () => {
  await withDb(async (db) => {
    const handle = await openTargetWritable(config());
    try {
      const coll = handle.collection('users');
      const docs = [userDoc('user-ONE'), userDoc('user-TWO'), userDoc('user-THREE')];

      // First run: all three are inserts.
      const plan1 = planInserts({ collection: 'users', docs, existingIds: [] });
      assert.equal(plan1.allowed, true);
      assert.equal(plan1.toInsert.length, 3);
      const run1 = await runInserts({ collection: 'users', handle: coll, toInsert: plan1.toInsert });
      assert.equal(run1.inserted, 3);
      assert.equal(run1.failed, 0);
      assert.equal(await db.collection('users').countDocuments(), 3);

      // Second run: the target now has those ids, so they are SKIPPED, never
      // re-inserted and never overwritten.
      const existingIds = new Set((await db.collection('users').find({}).toArray()).map((d) => String(d._id)));
      const plan2 = planInserts({ collection: 'users', docs: [userDoc('user-ONE', { isActive: false })], existingIds });
      assert.equal(plan2.toInsert.length, 0);
      assert.equal(plan2.skipped.length, 1);
      const run2 = await runInserts({ collection: 'users', handle: coll, toInsert: plan2.toInsert });
      assert.equal(run2.inserted, 0);

      // A caller that FORGETS the existing-id check still cannot double-write:
      // the duplicate key is reported as a conflict, not raised as a crash.
      const plan3 = planInserts({ collection: 'users', docs: [userDoc('user-ONE')], existingIds: [] });
      const run3 = await runInserts({ collection: 'users', handle: coll, toInsert: plan3.toInsert });
      assert.equal(run3.inserted, 0);
      assert.equal(run3.conflicted, 1);
      assert.equal(run3.aborted, false, 'a duplicate key is not an abort');
      assert.equal(await db.collection('users').countDocuments(), 3);
      // The original document is untouched.
      const one = await db.collection('users').findOne({ _id: 'user-ONE' });
      assert.equal(one.isActive, true);
    } finally {
      await handle.close();
    }
  });
});

test('update: a reviewed update is applied and its pre-image restores the original', opts, async () => {
  await withDb(async (db, dir) => {
    const handle = await openTargetWritable(config());
    try {
      const coll = handle.collection('users');
      await coll.insertMany([userDoc('user-STF007')]);

      const live = await coll.readDocument('user-STF007');
      const store = createPreImageStore({ dir });
      const pre = store.capture({ collection: 'users', id: 'user-STF007', doc: live });
      assert.equal(pre.lossless, true);

      const records = [{
        collection: 'users', key: 'user-STF007', outcome: OUTCOME.UPDATE,
        existingId: 'user-STF007',
        doc: { _id: 'user-STF007', isActive: false },
        changedFields: ['isActive'],
      }];
      const plan = planUpdates({
        collection: 'users',
        records,
        liveDocsById: new Map([['user-STF007', live]]),
        preImagesByKey: new Map([['user-STF007', pre]]),
      });
      assert.equal(plan.allowed, true);
      assert.equal(plan.toUpdate.length, 1);
      assert.deepEqual(plan.toUpdate[0].set, { isActive: false });

      const summary = await runUpdates({
        collection: 'users',
        handle: coll,
        toUpdate: plan.toUpdate,
        verifyPreImage: async (c, id, hash) => store.verify({ collection: c, id, expectedHash: hash }).ok,
        verifyCas: async (id, hash) => {
          const doc = await coll.readDocument(id);
          return Boolean(doc) && docHash(doc) === hash;
        },
      });
      assert.equal(summary.updated, 1);
      assert.equal(summary.aborted, false);
      assert.equal((await coll.readDocument('user-STF007')).isActive, false);

      // RECOVERY: the stored pre-image still yields the ORIGINAL document.
      const restored = store.restore({ collection: 'users', id: 'user-STF007' });
      assert.equal(restored.verified, true);
      assert.equal(restored.doc.isActive, true, 'the pre-image must restore the pre-update state');
      assert.equal(restored.doc.email, 'user-STF007@example.edu');

      // RE-RUN: the target already holds the proposed value, so nothing is
      // re-applied.
      const after = await coll.readDocument('user-STF007');
      const rerun = planUpdates({
        collection: 'users',
        records,
        liveDocsById: new Map([['user-STF007', after]]),
        preImagesByKey: new Map([['user-STF007', store.capture({ collection: 'users', id: 'user-STF007', doc: after })]]),
      });
      assert.equal(rerun.toUpdate.length, 0);
      assert.equal(rerun.skipped.length, 1);
    } finally {
      await handle.close();
    }
  });
});

test('update: compare-and-swap stops a write when the live document has changed', opts, async () => {
  await withDb(async (db, dir) => {
    const handle = await openTargetWritable(config());
    try {
      const coll = handle.collection('users');
      await coll.insertMany([userDoc('user-CAS')]);
      const live = await coll.readDocument('user-CAS');
      const store = createPreImageStore({ dir });
      const pre = store.capture({ collection: 'users', id: 'user-CAS', doc: live });

      const plan = planUpdates({
        collection: 'users',
        records: [{
          collection: 'users', key: 'user-CAS', outcome: OUTCOME.UPDATE, existingId: 'user-CAS',
          doc: { _id: 'user-CAS', isActive: false }, changedFields: ['isActive'],
        }],
        liveDocsById: new Map([['user-CAS', live]]),
        preImagesByKey: new Map([['user-CAS', pre]]),
      });

      // A concurrent writer changes the document between planning and writing.
      await db.collection('users').updateOne({ _id: 'user-CAS' }, { $set: { email: 'changed@example.edu' } });

      const summary = await runUpdates({
        collection: 'users',
        handle: coll,
        toUpdate: plan.toUpdate,
        verifyPreImage: async (c, id, hash) => store.verify({ collection: c, id, expectedHash: hash }).ok,
        verifyCas: async (id, hash) => {
          const doc = await coll.readDocument(id);
          return Boolean(doc) && docHash(doc) === hash;
        },
      });
      assert.equal(summary.updated, 0);
      assert.equal(summary.aborted, true);
      assert.match(summary.abortedReason, /compare-and-swap failed/);
      const after = await coll.readDocument('user-CAS');
      assert.equal(after.isActive, true, 'the concurrent writer must not be overwritten');
      assert.equal(after.email, 'changed@example.edu');
    } finally {
      await handle.close();
    }
  });
});

test('update: an interrupted run stops, reports where, and resumes without double-writing', opts, async () => {
  await withDb(async (db, dir) => {
    const handle = await openTargetWritable(config());
    try {
      const ids = ['user-A', 'user-B', 'user-C'];
      await handle.collection('users').insertMany(ids.map((id) => userDoc(id)));
      const store = createPreImageStore({ dir });

      const records = [];
      const liveDocsById = new Map();
      const preImagesByKey = new Map();
      for (const id of ids) {
        const live = await handle.collection('users').readDocument(id);
        liveDocsById.set(id, live);
        preImagesByKey.set(id, store.capture({ collection: 'users', id, doc: live }));
        records.push({
          collection: 'users', key: id, outcome: OUTCOME.UPDATE, existingId: id,
          doc: { _id: id, isActive: false }, changedFields: ['isActive'],
        });
      }
      const plan = planUpdates({ collection: 'users', records, liveDocsById, preImagesByKey });
      assert.equal(plan.toUpdate.length, 3);

      // Fail the SECOND write at the driver level.
      let calls = 0;
      const failing = {
        name: 'users',
        async updateOne(filter, update, options) {
          calls += 1;
          if (calls === 2) throw new Error('simulated driver failure');
          return handle.collection('users').updateOne(filter, update, options);
        },
        async readDocument(id) { return handle.collection('users').readDocument(id); },
      };
      const first = await runUpdates({
        collection: 'users',
        handle: failing,
        toUpdate: plan.toUpdate,
        verifyPreImage: async (c, id, hash) => store.verify({ collection: c, id, expectedHash: hash }).ok,
        verifyCas: async (id, hash) => {
          const doc = await handle.collection('users').readDocument(id);
          return Boolean(doc) && docHash(doc) === hash;
        },
      });
      assert.equal(first.updated, 1);
      assert.equal(first.failed, 1);
      assert.equal(first.aborted, true);
      assert.equal(calls, 2, 'the third write must never be attempted');
      assert.equal((await handle.collection('users').readDocument('user-A')).isActive, false);
      assert.equal((await handle.collection('users').readDocument('user-B')).isActive, true);
      assert.equal((await handle.collection('users').readDocument('user-C')).isActive, true);

      // RESUME: re-plan against the CURRENT state. The applied update is
      // already satisfied and is skipped; the other two are applied.
      const records2 = [];
      const live2 = new Map();
      const pre2 = new Map();
      for (const id of ids) {
        const live = await handle.collection('users').readDocument(id);
        live2.set(id, live);
        pre2.set(id, store.capture({ collection: 'users', id, doc: live }));
        records2.push({
          collection: 'users', key: id, outcome: OUTCOME.UPDATE, existingId: id,
          doc: { _id: id, isActive: false }, changedFields: ['isActive'],
        });
      }
      const plan2 = planUpdates({ collection: 'users', records: records2, liveDocsById: live2, preImagesByKey: pre2 });
      assert.equal(plan2.toUpdate.length, 2);
      assert.equal(plan2.skipped.length, 1);
      const second = await runUpdates({
        collection: 'users',
        handle: handle.collection('users'),
        toUpdate: plan2.toUpdate,
        verifyPreImage: async (c, id, hash) => store.verify({ collection: c, id, expectedHash: hash }).ok,
        verifyCas: async (id, hash) => {
          const doc = await handle.collection('users').readDocument(id);
          return Boolean(doc) && docHash(doc) === hash;
        },
      });
      assert.equal(second.updated, 2);
      for (const id of ids) {
        assert.equal((await handle.collection('users').readDocument(id)).isActive, false);
      }
    } finally {
      await handle.close();
    }
  });
});

test('update: a deleted pre-image blocks the write before it happens', opts, async () => {
  await withDb(async (db, dir) => {
    const fs = await import('node:fs');
    const handle = await openTargetWritable(config());
    try {
      await handle.collection('users').insertMany([userDoc('user-PRE')]);
      const live = await handle.collection('users').readDocument('user-PRE');
      const store = createPreImageStore({ dir });
      const pre = store.capture({ collection: 'users', id: 'user-PRE', doc: live });
      const plan = planUpdates({
        collection: 'users',
        records: [{
          collection: 'users', key: 'user-PRE', outcome: OUTCOME.UPDATE, existingId: 'user-PRE',
          doc: { _id: 'user-PRE', isActive: false }, changedFields: ['isActive'],
        }],
        liveDocsById: new Map([['user-PRE', live]]),
        preImagesByKey: new Map([['user-PRE', pre]]),
      });

      // The recovery artefact disappears between planning and writing.
      fs.rmSync(pre.file);

      const summary = await runUpdates({
        collection: 'users',
        handle: handle.collection('users'),
        toUpdate: plan.toUpdate,
        verifyPreImage: async (c, id, hash) => store.verify({ collection: c, id, expectedHash: hash }).ok,
        verifyCas: async () => true,
      });
      assert.equal(summary.updated, 0);
      assert.equal(summary.aborted, true);
      assert.match(summary.abortedReason, /pre-image verification failed/);
      assert.equal((await handle.collection('users').readDocument('user-PRE')).isActive, true,
        'no write may happen without proven recovery data');
    } finally {
      await handle.close();
    }
  });
});
