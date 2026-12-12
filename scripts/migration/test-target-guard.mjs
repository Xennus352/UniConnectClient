// ============================================================================
// DISPOSABLE TEST TARGET GUARD -- fail-closed protection for the destructive
// migration test suites.
//
// The suites in `scripts/migration/tests/` that touch a real MongoDB
// (target-writable.test.mjs, adapter-integration.test.mjs) DROP databases,
// create collections and insert marker documents. They are only safe against
// an explicitly isolated, disposable test server.
//
// This guard makes that a hard requirement:
//
//   1. The operator must acknowledge the target explicitly
//      (MIGRATION_TEST_DISPOSABLE_TARGET=1). Fail-closed: no acknowledgement
//      means the suites do not run at all.
//   2. The URI must address a loopback host.
//   3. The PORT must not be a protected instance port. This is checked BEFORE
//      any connection is opened, so a live-target URI is refused without the
//      live server being contacted at all.
//   4. The DATABASE NAME must not be a protected instance database, and must
//      match the disposable test-name pattern. The database name alone is
//      NEVER sufficient to make a target acceptable.
//   5. The resolved SERVER IDENTITY (serverStatus().host / hello) must be
//      resolved -- an unresolvable identity FAILS CLOSED -- and must not be a
//      known protected instance identity.
//
// Together, (3) and (5) mean the guard refuses the live application instance
// (localhost:27017 and its container/server identity) even when the database
// name is changed to something that looks like a test database.
//
// The guard performs no write of any kind: the identity probe is a read-only
// `hello` + `serverStatus`.
// ============================================================================

export const GUARD_ERROR_CODE = 'DISPOSABLE_TEST_TARGET_REQUIRED';

/** Environment variable that acknowledges "this really is a disposable target". */
export const DISPOSABLE_TARGET_ACK_ENV = 'MIGRATION_TEST_DISPOSABLE_TARGET';

/** Environment variable listing extra protected server identities (comma separated). */
export const PROTECTED_HOSTS_ENV = 'MIGRATION_TEST_PROTECTED_HOSTS';

/** Loopback aliases accepted for a disposable test target. */
export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Database names that may never be used as a destructive test target. */
export const PROTECTED_DATABASES = new Set([
  'uniconnect',
  'uniconnect_clone',
  'uniconnect_recovery_verify_20261023',
]);

/**
 * Known protected instances. `ports` are stable; `hosts` are the CURRENT
 * container/server identities of those instances (a container id changes when
 * the container is recreated, which is exactly why the port check exists and
 * runs first). Operators can register more identities through
 * MIGRATION_TEST_PROTECTED_HOSTS.
 */
export const PROTECTED_INSTANCES = [
  {
    id: 'live-app-target',
    role: 'live application target (MongoDB on 127.0.0.1:27017)',
    ports: ['27017'],
    hosts: ['b9b56bacc89b'],
  },
  {
    id: 'migration-clone',
    role: 'migration clone (MongoDB on 127.0.0.1:27018)',
    ports: ['27018'],
    hosts: ['063102084ca4'],
  },
  {
    id: 'recovery-verification',
    role: 'recovery verification database (MongoDB on 127.0.0.1:27021)',
    ports: ['27021'],
    hosts: ['9e6a9d01ebcc'],
  },
];

/** Disposable test databases must look like this. */
export const DISPOSABLE_DB_PATTERN = /^uniconnect_migration_[a-z0-9_]+_test$/;

export class DisposableTestTargetError extends Error {
  constructor(blockers, details = {}) {
    super(
      'Refusing to run a destructive test suite: the configured MongoDB target is not an '
      + 'explicitly isolated disposable test target.\n  - ' + blockers.join('\n  - '),
    );
    this.name = 'DisposableTestTargetError';
    this.code = GUARD_ERROR_CODE;
    this.blockers = blockers;
    this.details = details;
  }
}

/** Parse the parts of a mongodb URI this guard needs. Never returns credentials. */
export function parseMongoUri(uri) {
  const m = /^mongodb(\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)(?:\/([^?]*))?(?:\?(.*))?$/.exec(String(uri ?? ''));
  if (!m) return null;
  const authority = m[2];
  const host = authority.replace(/:\d+$/, '');
  const port = /:(\d+)$/.exec(authority)?.[1] ?? '27017';
  return {
    scheme: m[1] ? 'mongodb+srv' : 'mongodb',
    host: host.replace(/^\[|\]$/g, ''),
    port,
    dbPath: m[3] ? decodeURIComponent(m[3]) : null,
  };
}

function protectedHosts(env) {
  const extra = String(env?.[PROTECTED_HOSTS_ENV] ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  const hosts = new Set();
  for (const instance of PROTECTED_INSTANCES) for (const h of instance.hosts) hosts.add(h);
  for (const h of extra) hosts.add(h);
  return hosts;
}

function protectedPorts() {
  const ports = new Set();
  for (const instance of PROTECTED_INSTANCES) for (const p of instance.ports) ports.add(p);
  return ports;
}

/** Read-only identity probe. Resolves the server identity of a mongod. */
export async function resolveServerIdentityFromServer(uri) {
  const { MongoClient } = await import('mongodb');
  const client = new MongoClient(uri, { maxPoolSize: 1, serverSelectionTimeoutMS: 8000 });
  await client.connect();
  try {
    const hello = await client.db('admin').command({ hello: 1 });
    let serverHost = null;
    let setName = hello.setName ?? null;
    try {
      const status = await client.db('admin').command({ serverStatus: 1 });
      serverHost = status.host ?? null;
    } catch {
      // serverStatus can require privileges; `hello` still gives a usable identity.
      serverHost = hello.me ?? hello.hosts?.[0] ?? null;
    }
    return { serverHost: serverHost ? String(serverHost) : null, setName };
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Evaluate the guard without throwing.
 * @returns {{ok:boolean, blockers:string[], details:object}}
 */
export async function evaluateDisposableTestTarget({
  uri,
  dbName,
  env = process.env,
  label = 'destructive test suite',
  resolveServerIdentity = resolveServerIdentityFromServer,
} = {}) {
  const blockers = [];
  const details = { label, uri: String(uri ?? '').replace(/\/\/[^@/]+@/, '//<redacted>@'), dbName: dbName ?? null };

  // (1) explicit acknowledgement -- fail closed.
  if (String(env?.[DISPOSABLE_TARGET_ACK_ENV] ?? '') !== '1') {
    blockers.push(
      `${DISPOSABLE_TARGET_ACK_ENV}=1 is not set: a destructive test suite must be pointed at an `
      + 'explicitly acknowledged disposable test target',
    );
  }

  // (2) URI shape.
  const parsed = parseMongoUri(uri);
  if (!parsed) {
    blockers.push('MONGODB_URI is missing or cannot be parsed');
    return { ok: false, blockers, details };
  }
  details.host = parsed.host;
  details.port = parsed.port;

  if (!LOOPBACK_HOSTS.has(parsed.host)) {
    blockers.push(`host "${parsed.host}" is not a loopback address: a disposable test target must be local`);
  }

  // (3) protected ports -- checked BEFORE any connection is opened.
  const ports = protectedPorts();
  if (ports.has(parsed.port)) {
    const instance = PROTECTED_INSTANCES.find((i) => i.ports.includes(parsed.port));
    blockers.push(
      `port ${parsed.port} is the ${instance ? instance.role : 'a protected instance'} and must never be `
      + 'used by a destructive test suite, whatever the database name is',
    );
  }

  // (4) protected / malformed database names.
  if (!dbName) {
    blockers.push('no target database name was given');
  } else if (PROTECTED_DATABASES.has(dbName)) {
    blockers.push(`database "${dbName}" is a protected instance database`);
  } else if (!DISPOSABLE_DB_PATTERN.test(dbName)) {
    blockers.push(
      `database "${dbName}" does not match the disposable test pattern `
      + `${DISPOSABLE_DB_PATTERN.source}`,
    );
  }

  // (5) resolved server identity -- fail closed when it cannot be established.
  if (parsed.host && LOOPBACK_HOSTS.has(parsed.host) && !ports.has(parsed.port)) {
    let identity = null;
    try {
      identity = await resolveServerIdentity(uri);
    } catch (err) {
      blockers.push(
        `the server identity of ${parsed.host}:${parsed.port} could not be resolved `
        + `(${String(err?.message ?? err)}); refusing to run because the target cannot be proven disposable`,
      );
    }
    if (identity) {
      details.serverHost = identity.serverHost;
      details.setName = identity.setName;
      const hosts = protectedHosts(env);
      if (identity.serverHost && hosts.has(identity.serverHost)) {
        blockers.push(
          `the server identity "${identity.serverHost}" is a protected instance; refusing to run `
          + 'against it, whatever the database name is',
        );
      }
      if (!identity.serverHost) {
        blockers.push('the server identity could not be established; refusing to run (fail closed)');
      }
    }
  }

  return { ok: blockers.length === 0, blockers, details };
}

/**
 * Assert the target is an explicitly isolated disposable test target.
 * Throws DisposableTestTargetError (code DISPOSABLE_TEST_TARGET_REQUIRED)
 * when it is not. Call this BEFORE the first database write or drop.
 */
export async function assertDisposableTestTarget(options = {}) {
  const result = await evaluateDisposableTestTarget(options);
  if (!result.ok) {
    throw new DisposableTestTargetError(result.blockers, result.details);
  }
  return result;
}
