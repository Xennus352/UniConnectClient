// ============================================================================
// THE WRITE-CAPABLE TARGET ADAPTER, against a REAL MongoDB.
//
// These tests use a DISPOSABLE test database on a DISPOSABLE test server. It is
// NEVER `uniconnect`: the adapter refuses that name unconditionally, and the
// tests assert that refusal.
//
// DESTRUCTIVE-TEST GUARD: this suite DROPS databases, creates collections and
// inserts marker documents. It refuses to run unless the target is an
// explicitly isolated disposable test server -- the live application instance,
// the migration clone and the recovery verification instance are refused by
// PORT and by resolved SERVER IDENTITY, so a renamed database does not make
// them acceptable. See ../test-target-guard.mjs; the guard runs BEFORE the
// first write or drop.
//
// The suite SKIPS (rather than fails) when no MONGODB_URI is configured, so
// the offline test run stays green on a machine with no MongoDB. When a
// MONGODB_URI IS configured but is not an approved disposable target, the
// guard REFUSES loudly (non-zero exit) instead of skipping.
// ============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';

import {
  openTargetWritable,
  openTargetReadOnly,
  targetWriteCapability,
} from '../target.mjs';
import { targetIdentity } from '../config.mjs';
import { assertDisposableTestTarget } from '../test-target-guard.mjs';

const URI = process.env.MONGODB_URI || '';
const TEST_DB = 'uniconnect_migration_adapter_test';
const CLONE_TOKEN = 'test-clone-token-not-a-secret';
const ATTESTATION = 'test-attestation-reference';

const haveMongo = Boolean(URI);
const opts = { skip: haveMongo ? false : 'MONGODB_URI is not set; the adapter test needs a real MongoDB' };

// Fail-closed, BEFORE the first database write or drop. Refuses the live
// application instance (127.0.0.1:27017 and its server identity) even when the
// database name is changed, and refuses any target that is not explicitly
// acknowledged as disposable.
if (haveMongo) {
  await assertDisposableTestTarget({
    uri: URI,
    dbName: TEST_DB,
    label: 'target-writable.test.mjs',
  });
}

/** The URI with its database path replaced, so the test database name agrees
 *  with the URI path (the gate refuses a mismatch). Credentials are untouched. */
function testUri(dbName) {
  const m = /^([a-zA-Z0-9+.-]+:\/\/[^/]*)(\/[^?]*)?(\?.*)?$/.exec(URI);
  if (!m) return URI;
  return `${m[1]}/${dbName}${m[3] || ''}`;
}

/** A config that satisfies EVERY gate condition for the disposable test DB. */
function testConfig(overrides = {}) {
  const base = {
    targetUri: testUri(TEST_DB),
    targetDbName: TEST_DB,
    writesRequested: true,
    cloneToken: CLONE_TOKEN,
    cloneAttestationRef: ATTESTATION,
    allowedTargetIds: [],
    backupHashVerified: true,
    decisionsApproved: true,
    dryRunReviewed: true,
    ...overrides,
  };
  // The allowlist must contain this target's identity, unless the caller is
  // deliberately testing the refusal of an EMPTY allowlist.
  if (!('allowedTargetIds' in overrides)) {
    const identity = targetIdentity(base);
    base.allowedTargetIds = [identity.normalized];
  }
  return base;
}

async function withTestDb(fn) {
  const client = new MongoClient(URI, { maxPoolSize: 2, serverSelectionTimeoutMS: 8000 });
  await client.connect();
  const db = client.db(TEST_DB);
  try {
    await db.dropDatabase();
    // The clone marker: a token and an identity binding, exactly as the gate
    // requires.
    const identity = targetIdentity(testConfig());
    await db.collection('_migration_meta').insertOne({
      _id: 'clone-identity',
      clone: true,
      token: CLONE_TOKEN,
      identity: identity.normalized,
      markedAt: new Date().toISOString(),
    });
    return await fn(db, client);
  } finally {
    await db.dropDatabase().catch(() => {});
    await client.close().catch(() => {});
  }
}

test('the adapter refuses the LIVE database name, whatever the environment says', opts, async () => {
  // Even with EVERY gate condition satisfied -- writes requested, a clone
  // token, an attestation and a matching allowlist -- the live application
  // database is refused. This is the single most important assertion here.
  const live = testConfig({ targetDbName: 'uniconnect', targetUri: testUri('uniconnect') });
  await assert.rejects(
    () => openTargetWritable(live),
    (err) => {
      assert.equal(err.code, 'WRITE_BLOCKED');
      assert.match(err.message, /LIVE application database and is NEVER writable/);
      return true;
    },
  );
});

test('the capability report always carries the live-database refusal', opts, () => {
  const live = testConfig({ targetDbName: 'uniconnect', targetUri: testUri('uniconnect') });
  const cap = targetWriteCapability(live);
  assert.equal(cap.available, false);
  assert.ok(cap.blockers.some((b) => /NEVER writable/.test(b)));
});

test('the capability report lists every missing operator assertion', opts, () => {
  for (const [flag, pattern] of [
    ['backupHashVerified', /MIGRATION_BACKUP_HASH_VERIFIED/],
    ['decisionsApproved', /MIGRATION_DECISIONS_APPROVED/],
    ['dryRunReviewed', /MIGRATION_DRY_RUN_REVIEWED/],
  ]) {
    const cap = targetWriteCapability(testConfig({ [flag]: false }));
    assert.equal(cap.available, false, `${flag}=false must make the write path unavailable`);
    assert.ok(cap.blockers.some((b) => pattern.test(b)), `${flag} must be reported`);
  }
});

test('the adapter refuses a target that is not on the allowlist', opts, async () => {
  await withTestDb(async () => {
    const cfg = testConfig({ allowedTargetIds: [] });
    await assert.rejects(() => openTargetWritable(cfg), (err) => {
      assert.equal(err.code, 'WRITE_BLOCKED');
      assert.ok(err.blockers.some((b) => /MIGRATION_ALLOWED_TARGET_IDS is empty/.test(b)));
      return true;
    });
  });
});

test('the adapter refuses a target whose clone marker is missing', opts, async () => {
  const client = new MongoClient(URI, { maxPoolSize: 2 });
  await client.connect();
  const db = client.db(TEST_DB);
  try {
    await db.dropDatabase();
    await assert.rejects(() => openTargetWritable(testConfig()), (err) => {
      assert.equal(err.code, 'WRITE_BLOCKED');
      assert.ok(err.blockers.some((b) => /clone marker not verified/.test(b)));
      return true;
    });
  } finally {
    await db.dropDatabase().catch(() => {});
    await client.close().catch(() => {});
  }
});

test('the adapter refuses a clone marker whose token does not match', opts, async () => {
  const client = new MongoClient(URI, { maxPoolSize: 2 });
  await client.connect();
  const db = client.db(TEST_DB);
  try {
    await db.dropDatabase();
    const identity = targetIdentity(testConfig());
    await db.collection('_migration_meta').insertOne({
      _id: 'clone-identity', clone: true, token: 'a-different-token', identity: identity.normalized,
    });
    await assert.rejects(() => openTargetWritable(testConfig()), (err) => {
      assert.equal(err.code, 'WRITE_BLOCKED');
      assert.ok(err.blockers.some((b) => /clone marker not verified/.test(b)));
      return true;
    });
  } finally {
    await db.dropDatabase().catch(() => {});
    await client.close().catch(() => {});
  }
});

test('the adapter refuses a clone marker with no token at all', opts, async () => {
  const client = new MongoClient(URI, { maxPoolSize: 2 });
  await client.connect();
  const db = client.db(TEST_DB);
  try {
    await db.dropDatabase();
    const identity = targetIdentity(testConfig());
    await db.collection('_migration_meta').insertOne({
      _id: 'clone-identity', clone: true, identity: identity.normalized,
    });
    await assert.rejects(() => openTargetWritable(testConfig()), (err) => {
      assert.equal(err.code, 'WRITE_BLOCKED');
      assert.ok(err.blockers.some((b) => /clone marker not verified/.test(b)));
      return true;
    });
  } finally {
    await db.dropDatabase().catch(() => {});
    await client.close().catch(() => {});
  }
});

test('the adapter refuses when the attestation is missing', opts, async () => {
  await withTestDb(async () => {
    const cfg = testConfig({ cloneAttestationRef: '' });
    await assert.rejects(() => openTargetWritable(cfg), (err) => {
      assert.equal(err.code, 'WRITE_BLOCKED');
      assert.ok(err.blockers.some((b) => /clone attestation is required/.test(b)));
      return true;
    });
  });
});

test('the adapter refuses when an operator assertion is missing', opts, async () => {
  await withTestDb(async () => {
    for (const [flag, pattern, label] of [
      ['backupHashVerified', /MIGRATION_BACKUP_HASH_VERIFIED is not verified/, 'backup hash not verified'],
      ['decisionsApproved', /MIGRATION_DECISIONS_APPROVED is not approved/, 'decisions not approved'],
      ['dryRunReviewed', /MIGRATION_DRY_RUN_REVIEWED is not reviewed/, 'dry run not reviewed'],
    ]) {
      const cfg = testConfig({ [flag]: false });
      await assert.rejects(() => openTargetWritable(cfg), (err) => {
        assert.equal(err.code, 'WRITE_BLOCKED', label);
        assert.ok(err.blockers.some((b) => pattern.test(b)), `${label} must report its blocker`);
        return true;
      });
    }
  });
});

test('the adapter refuses when MIGRATION_ALLOW_WRITES is not set', opts, async () => {
  await withTestDb(async () => {
    const cfg = testConfig({ writesRequested: false });
    await assert.rejects(() => openTargetWritable(cfg), (err) => {
      assert.equal(err.code, 'WRITE_BLOCKED');
      assert.ok(err.blockers.some((b) => /MIGRATION_ALLOW_WRITES is not 1/.test(b)));
      return true;
    });
  });
});

test('a fully-gated disposable target opens and can insert and update', opts, async () => {
  await withTestDb(async (db) => {
    const handle = await openTargetWritable(testConfig());
    try {
      const coll = handle.collection('probe');
      // INSERT
      const r = await coll.insertMany([
        { _id: 'p1', value: 1 },
        { _id: 'p2', value: 2 },
      ], { ordered: false });
      assert.equal(r.insertedCount, 2);
      assert.equal(await db.collection('probe').countDocuments(), 2);
      // UPDATE
      const u = await coll.updateOne({ _id: 'p1' }, { $set: { value: 99 } });
      assert.equal(u.matchedCount, 1);
      assert.equal(u.modifiedCount, 1);
      const after = await coll.readDocument('p1');
      assert.equal(after.value, 99);
    } finally {
      await handle.close();
    }
  });
});

test('the writable handle exposes NO delete or drop surface', opts, async () => {
  await withTestDb(async () => {
    const handle = await openTargetWritable(testConfig());
    try {
      const coll = handle.collection('probe');
      for (const forbidden of [
        'deleteOne', 'deleteMany', 'drop', 'dropCollection', 'bulkWrite',
        'replaceOne', 'findOneAndUpdate', 'findOneAndDelete', 'findOneAndReplace',
        'remove', 'renameCollection', 'createIndex',
      ]) {
        assert.equal(coll[forbidden], undefined, `the handle must not expose ${forbidden}`);
      }
      // And the handle itself must not expose a raw collection or database.
      for (const forbidden of ['db', 'collection_', 'raw', 'client']) {
        assert.equal(handle[forbidden], undefined, `the handle must not expose ${forbidden}`);
      }
      // The only write methods are the two the executors need.
      assert.equal(typeof coll.insertMany, 'function');
      assert.equal(typeof coll.updateOne, 'function');
    } finally {
      await handle.close();
    }
  });
});

test('a duplicate key is reported, not swallowed', opts, async () => {
  await withTestDb(async (db) => {
    const handle = await openTargetWritable(testConfig());
    try {
      const coll = handle.collection('probe');
      await coll.insertMany([{ _id: 'dup', value: 1 }]);
      let code = null;
      try {
        await coll.insertMany([{ _id: 'dup', value: 2 }], { ordered: false });
      } catch (err) {
        code = err.code;
      }
      assert.equal(code, 11000, 'the driver duplicate-key code must surface');
      assert.equal(await db.collection('probe').countDocuments(), 1, 'the original survives');
    } finally {
      await handle.close();
    }
  });
});

test('the read-only handle still cannot write', opts, async () => {
  await withTestDb(async () => {
    const ro = await openTargetReadOnly(testConfig());
    try {
      for (const forbidden of ['insertMany', 'updateOne', 'insertOne', 'deleteMany', 'drop']) {
        assert.equal(ro[forbidden], undefined, `the read-only handle must not expose ${forbidden}`);
      }
    } finally {
      await ro.close();
    }
  });
});

test('the live database is untouched by the whole suite', opts, async () => {
  // A final belt-and-braces check: the disposable test database is the only
  // thing this suite writes to, and `uniconnect` is never opened for writing.
  const client = new MongoClient(URI, { maxPoolSize: 2 });
  await client.connect();
  try {
    const live = client.db('uniconnect');
    const marker = await live.collection('_migration_meta').countDocuments();
    assert.equal(marker, 0, 'the live database must never receive a clone marker');
  } finally {
    await client.close().catch(() => {});
  }
});
