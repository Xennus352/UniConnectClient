// ============================================================================
// REGRESSION TESTS for the destructive-test target guard.
//
// Proves:
//   (a) the live application instance is refused;
//   (b) the live host is still refused when the DATABASE NAME is changed to a
//       test-looking name, and when the port is not the live port either
//       (i.e. the refusal is by SERVER IDENTITY, not by name);
//   (c) an explicitly acknowledged disposable test server is accepted;
//   (d) the guard fails closed (no acknowledgement, unresolvable identity,
//       protected database name, non-loopback host);
//   (e) both destructive suites invoke the guard BEFORE their first
//       database write or drop.
//
// These tests are hermetic: no live, clone or recovery instance is contacted.
// The identity probe is injected, so the "live" cases are proven without
// opening a connection to anything.
// ============================================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  assertDisposableTestTarget,
  evaluateDisposableTestTarget,
  DisposableTestTargetError,
  GUARD_ERROR_CODE,
  DISPOSABLE_TARGET_ACK_ENV,
  DISPOSABLE_DB_PATTERN,
  PROTECTED_INSTANCES,
} from '../test-target-guard.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const LIVE_SERVER_HOST = 'b9b56bacc89b'; // the live `uniconnect-mongo` container identity
const LIVE_URI = 'mongodb://uniconnect:uniconnect@127.0.0.1:27017/uniconnect?authSource=admin';
const ACK = { [DISPOSABLE_TARGET_ACK_ENV]: '1' };

/** An injected identity probe: no connection is ever opened. */
const identityOf = (serverHost) => async () => ({ serverHost, setName: null });
const identityUnavailable = async () => { throw new Error('simulated: server unreachable'); };
const identityNever = async () => { throw new Error('the identity probe must not be reached for a protected port'); };

// ---------------------------------------------------------------------------
// (a) live-target refusal
// ---------------------------------------------------------------------------

test('refuses the live application instance by port, before opening any connection', async () => {
  const result = await evaluateDisposableTestTarget({
    uri: LIVE_URI,
    dbName: 'uniconnect_migration_adapter_test',
    env: ACK,
    resolveServerIdentity: identityNever,
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.blockers.some((b) => /port 27017 is the live application target/.test(b)),
    `expected a live-port refusal, got: ${JSON.stringify(result.blockers)}`,
  );
});

test('refuses the live application instance even with a test-looking database name', async () => {
  const result = await evaluateDisposableTestTarget({
    uri: LIVE_URI,
    dbName: 'uniconnect_migration_adapter_test',
    env: ACK,
    resolveServerIdentity: identityOf(LIVE_SERVER_HOST),
  });
  assert.equal(result.ok, false);
  assert.ok(result.blockers.some((b) => /port 27017/.test(b)));
});

test('refuses the live server identity on a NON-live port and a non-test database name', async () => {
  // The port is disposable-looking and the database name is not a test name:
  // the refusal must still come from the resolved server identity.
  const result = await evaluateDisposableTestTarget({
    uri: 'mongodb://127.0.0.1:27099/whatever_database',
    dbName: 'whatever_database',
    env: ACK,
    resolveServerIdentity: identityOf(LIVE_SERVER_HOST),
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.blockers.some((b) => /server identity "b9b56bacc89b" is a protected instance/.test(b)),
    `expected an identity refusal, got: ${JSON.stringify(result.blockers)}`,
  );
  // ...and the refusal is not merely a naming rule.
  assert.ok(result.blockers.some((b) => /whatever the database name is/.test(b)));
});

test('assertDisposableTestTarget throws a stable, typed refusal for the live instance', async () => {
  await assert.rejects(
    () => assertDisposableTestTarget({
      uri: LIVE_URI,
      dbName: 'uniconnect_migration_adapter_test',
      env: ACK,
      resolveServerIdentity: identityOf(LIVE_SERVER_HOST),
    }),
    (err) => {
      assert.ok(err instanceof DisposableTestTargetError);
      assert.equal(err.code, GUARD_ERROR_CODE);
      assert.match(err.message, /not an explicitly isolated disposable test target/);
      assert.ok(err.blockers.length > 0);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// (b) alternate database name on the live host
// ---------------------------------------------------------------------------

test('refuses every database name on the live host, including protected ones', async () => {
  for (const dbName of ['uniconnect', 'uniconnect_clone', 'uniconnect_migration_adapter_test', 'totally_different_name']) {
    const result = await evaluateDisposableTestTarget({
      uri: LIVE_URI,
      dbName,
      env: ACK,
      resolveServerIdentity: identityOf(LIVE_SERVER_HOST),
    });
    assert.equal(result.ok, false, `dbName ${dbName} must be refused on the live host`);
  }
});

test('refuses the clone and recovery instances by port and by identity', async () => {
  for (const instance of PROTECTED_INSTANCES) {
    const port = instance.ports[0];
    const host = instance.hosts[0];
    const byPort = await evaluateDisposableTestTarget({
      uri: `mongodb://127.0.0.1:${port}/uniconnect_migration_adapter_test`,
      dbName: 'uniconnect_migration_adapter_test',
      env: ACK,
      resolveServerIdentity: identityNever,
    });
    assert.equal(byPort.ok, false, `${instance.id} must be refused by port`);
    const byIdentity = await evaluateDisposableTestTarget({
      uri: 'mongodb://127.0.0.1:27099/uniconnect_migration_adapter_test',
      dbName: 'uniconnect_migration_adapter_test',
      env: ACK,
      resolveServerIdentity: identityOf(host),
    });
    assert.equal(byIdentity.ok, false, `${instance.id} must be refused by server identity`);
  }
});

// ---------------------------------------------------------------------------
// (c) success on an approved disposable test server
// ---------------------------------------------------------------------------

test('accepts an explicitly acknowledged disposable test server', async () => {
  const result = await evaluateDisposableTestTarget({
    uri: 'mongodb://127.0.0.1:27019/uniconnect_migration_adapter_test',
    dbName: 'uniconnect_migration_adapter_test',
    env: ACK,
    resolveServerIdentity: identityOf('disposable-test-01'),
  });
  assert.equal(result.ok, true, JSON.stringify(result.blockers));
  assert.deepEqual(result.blockers, []);
  assert.equal(result.details.serverHost, 'disposable-test-01');
  await assert.doesNotReject(() => assertDisposableTestTarget({
    uri: 'mongodb://127.0.0.1:27019/uniconnect_migration_adapter_test',
    dbName: 'uniconnect_migration_adapter_test',
    env: ACK,
    resolveServerIdentity: identityOf('disposable-test-01'),
  }));
});

test('the disposable database-name pattern admits the two suite databases and nothing else', () => {
  assert.ok(DISPOSABLE_DB_PATTERN.test('uniconnect_migration_adapter_test'));
  assert.ok(DISPOSABLE_DB_PATTERN.test('uniconnect_migration_executor_test'));
  assert.equal(DISPOSABLE_DB_PATTERN.test('uniconnect'), false);
  assert.equal(DISPOSABLE_DB_PATTERN.test('uniconnect_migration_test'), false);
  assert.equal(DISPOSABLE_DB_PATTERN.test('some_other_db'), false);
});

// ---------------------------------------------------------------------------
// (d) fail-closed behaviour
// ---------------------------------------------------------------------------

test('fails closed without the operator acknowledgement', async () => {
  const result = await evaluateDisposableTestTarget({
    uri: 'mongodb://127.0.0.1:27019/uniconnect_migration_adapter_test',
    dbName: 'uniconnect_migration_adapter_test',
    env: {},
    resolveServerIdentity: identityOf('disposable-test-01'),
  });
  assert.equal(result.ok, false);
  assert.ok(result.blockers.some((b) => /MIGRATION_TEST_DISPOSABLE_TARGET=1 is not set/.test(b)));
});

test('fails closed when the server identity cannot be resolved', async () => {
  const result = await evaluateDisposableTestTarget({
    uri: 'mongodb://127.0.0.1:27019/uniconnect_migration_adapter_test',
    dbName: 'uniconnect_migration_adapter_test',
    env: ACK,
    resolveServerIdentity: identityUnavailable,
  });
  assert.equal(result.ok, false);
  assert.ok(result.blockers.some((b) => /could not be resolved/.test(b)));
});

test('fails closed for a protected database name and for a non-loopback host', async () => {
  const protectedDb = await evaluateDisposableTestTarget({
    uri: 'mongodb://127.0.0.1:27019/uniconnect',
    dbName: 'uniconnect',
    env: ACK,
    resolveServerIdentity: identityOf('disposable-test-01'),
  });
  assert.equal(protectedDb.ok, false);
  assert.ok(protectedDb.blockers.some((b) => /protected instance database/.test(b)));

  const remote = await evaluateDisposableTestTarget({
    uri: 'mongodb://db.example.edu:27019/uniconnect_migration_adapter_test',
    dbName: 'uniconnect_migration_adapter_test',
    env: ACK,
    resolveServerIdentity: identityOf('disposable-test-01'),
  });
  assert.equal(remote.ok, false);
  assert.ok(remote.blockers.some((b) => /not a loopback address/.test(b)));
});

// ---------------------------------------------------------------------------
// (e) the guard runs BEFORE the first write/drop in both suites
// ---------------------------------------------------------------------------

test('both destructive suites invoke the guard before their first write or drop', () => {
  for (const suite of ['target-writable.test.mjs', 'adapter-integration.test.mjs']) {
    const src = fs.readFileSync(here(`./${suite}`), 'utf8');
    const guardAt = src.indexOf('await assertDisposableTestTarget(');
    assert.ok(guardAt > 0, `${suite} must call assertDisposableTestTarget`);
    const firstWrite = Math.min(
      ...['dropDatabase(', 'insertOne(', 'insertMany(', 'updateOne(', 'updateMany(']
        .map((op) => {
          const at = src.indexOf(op);
          return at < 0 ? Number.MAX_SAFE_INTEGER : at;
        }),
    );
    assert.ok(guardAt < firstWrite, `${suite}: the guard must be invoked before the first write/drop`);
    // The guard must not be behind an `if (haveMongo)` that only skips: it must
    // run whenever a target IS configured.
    assert.match(src, /if \(haveMongo\) \{\s*await assertDisposableTestTarget\(/);
  }
});

test('a real destructive suite refuses a live-target URI and never connects', () => {
  const suite = here('./target-writable.test.mjs');
  // Node's test runner marks its own children with NODE_TEST_CONTEXT; a
  // grandchild inheriting it would report to THIS runner instead of exiting
  // with its own status. Strip it so the child's real exit code is observed.
  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith('NODE_TEST_')) delete childEnv[key];
  }
  childEnv.MONGODB_URI = LIVE_URI;
  childEnv[DISPOSABLE_TARGET_ACK_ENV] = '';
  let output = '';
  let status = 0;
  try {
    output = execFileSync(process.execPath, ['--test', suite], {
      encoding: 'utf8',
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
    });
  } catch (err) {
    status = err.status ?? 1;
    output = `${err.stdout ?? ''}${err.stderr ?? ''}`;
  }
  assert.notEqual(status, 0, `the suite must exit non-zero when pointed at the live instance\n--- child output ---\n${output}`);
  assert.match(output, /DISPOSABLE_TEST_TARGET_REQUIRED|Refusing to run a destructive test suite/);
  // The guard refuses by port before any connection is opened.
  assert.doesNotMatch(output, /Successfully authenticated/);
});

// ---------------------------------------------------------------------------
// (c, integration) real operation on an approved disposable test server
// ---------------------------------------------------------------------------

const disposableUri = process.env.MIGRATION_TEST_DISPOSABLE_URI || '';
const disposableOpt = {
  skip: disposableUri && process.env[DISPOSABLE_TARGET_ACK_ENV] === '1'
    ? false
    : 'set MIGRATION_TEST_DISPOSABLE_URI and MIGRATION_TEST_DISPOSABLE_TARGET=1 to run the disposable-target integration case',
};

test('performs a real create/drop on an approved disposable test server', disposableOpt, async () => {
  const { MongoClient } = await import('mongodb');
  const dbName = 'uniconnect_migration_guard_test';
  const client = new MongoClient(disposableUri, { maxPoolSize: 2, serverSelectionTimeoutMS: 8000 });
  await client.connect();
  try {
    const db = client.db(dbName);
    await db.dropDatabase();
    await db.collection('_guard_probe').insertOne({ _id: 'probe', ok: true });
    assert.equal(await db.collection('_guard_probe').countDocuments(), 1);
    await db.dropDatabase();
    assert.equal(await db.listCollections({}, { nameOnly: true }).toArray().then((c) => c.length), 0);
  } finally {
    await client.close().catch(() => {});
  }
});
