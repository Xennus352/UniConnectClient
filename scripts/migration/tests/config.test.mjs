// Pure offline tests for config: identity parsing, clone evidence, write gate.
// No connection is ever opened.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  loadConfig,
  parseTargetUri,
  targetIdentity,
  looksLikeLiveDbName,
  inspectCloneMarker,
  evaluateWriteGate,
  assertWritesAllowed,
  WriteBlockedError,
  capabilities,
  LIVE_NAME_HINTS,
} from '../config.mjs';

test('loadConfig reports missing essentials and does not invent a default db name', () => {
  const c = loadConfig({});
  assert.equal(c.sourceUri, '');
  assert.equal(c.targetDbName, '');
  assert.equal(c.problems.length, 3);
});

test('loadConfig reads the clone-evidence variables', () => {
  const c = loadConfig({
    MONGODB_URI: 'mongodb://h/db',
    MONGODB_DB: 'db',
    NEON_DATABASE_URL: 'postgresql://x',
    MIGRATION_ALLOW_WRITES: '1',
    MIGRATION_CLONE_TOKEN: 'tok',
    MIGRATION_CLONE_ATTESTATION: 'att-1',
    MIGRATION_ALLOWED_TARGET_IDS: 'a,b',
    MIGRATION_SOURCE_ACCESS: 'enabled',
    MIGRATION_SOURCE_READONLY_ROLE: 'verified',
  });
  assert.equal(c.writesRequested, true);
  assert.equal(c.cloneToken, 'tok');
  assert.equal(c.cloneAttestationRef, 'att-1');
  assert.deepEqual(c.allowedTargetIds, ['a', 'b']);
  assert.equal(c.sourceAccessRequested, true);
  assert.equal(c.sourceRoleVerified, true);
});

test('parseTargetUri extracts host/port/db without credentials', () => {
  const srv = parseTargetUri('mongodb+srv://u:p@a.example.com/db?retry=true');
  assert.equal(srv.scheme, 'mongodb+srv');
  assert.equal(srv.srv, true);
  assert.equal(srv.hasCredentials, true);
  assert.deepEqual(srv.hosts, [{ host: 'a.example.com', port: null }]);
  assert.equal(srv.dbPath, 'db');

  const plain = parseTargetUri('mongodb://h1:27017,h2:27018/db');
  assert.deepEqual(plain.hosts, [
    { host: 'h1', port: 27017 },
    { host: 'h2', port: 27018 },
  ]);
});

test('targetIdentity contains no credentials and has a stable hash', () => {
  const id = targetIdentity({ targetUri: 'mongodb://user:pass@host:27017/db', targetDbName: 'db' });
  assert.equal(id.valid, true);
  assert.equal(id.hasCredentials, true);
  assert.doesNotMatch(id.label, /user|pass/);
  assert.match(id.label, /^mongodb:\/\/host:27017\/db$/);
  assert.match(id.hash, /^[0-9a-f]{16}$/);
  assert.equal(id.dbPathMismatch, false);
});

test('targetIdentity flags a URI/DB mismatch', () => {
  const id = targetIdentity({ targetUri: 'mongodb://host/prod', targetDbName: 'staging' });
  assert.equal(id.dbPathMismatch, true);
});

test('looksLikeLiveDbName is a name hint only', () => {
  assert.equal(looksLikeLiveDbName('uniconnect'), true);
  assert.equal(looksLikeLiveDbName('UNICONNECT'), true);
  assert.equal(looksLikeLiveDbName('uniconnect_clone'), false);
  assert.ok(LIVE_NAME_HINTS.includes('production'));
});

test('inspectCloneMarker fails closed on every missing element', async () => {
  const withMarker = (doc) => ({ readCloneMarker: async () => doc });
  const identity = { normalized: 'N' };

  assert.equal((await inspectCloneMarker(withMarker(null), { cloneToken: 't', identity })).verified, false);
  assert.equal((await inspectCloneMarker(withMarker({ clone: false }), { cloneToken: 't', identity })).verified, false);
  assert.equal((await inspectCloneMarker(withMarker({ clone: true }), { cloneToken: 't', identity })).verified, false);
  assert.equal(
    (await inspectCloneMarker(withMarker({ clone: true, token: 't' }), { cloneToken: '', identity })).verified,
    false,
  );
  assert.equal(
    (await inspectCloneMarker(withMarker({ clone: true, token: 't' }), { cloneToken: 'wrong', identity })).verified,
    false,
  );
  assert.equal(
    (await inspectCloneMarker(withMarker({ clone: true, token: 't' }), { cloneToken: 't', identity })).verified,
    false,
    'missing identity binding must fail',
  );
  assert.equal(
    (await inspectCloneMarker(withMarker({ clone: true, token: 't', identity: 'OTHER' }), { cloneToken: 't', identity }))
      .verified,
    false,
  );
});

test('inspectCloneMarker verifies only when token AND identity match', async () => {
  const target = { readCloneMarker: async () => ({ clone: true, token: 't', identity: 'N', markedAt: 'now' }) };
  const res = await inspectCloneMarker(target, { cloneToken: 't', identity: { normalized: 'N' } });
  assert.equal(res.verified, true);
  assert.equal(res.markedAt, 'now');
});

test('inspectCloneMarker treats an unreadable marker as not verified', async () => {
  const target = {
    readCloneMarker: async () => {
      throw new Error('boom');
    },
  };
  assert.equal((await inspectCloneMarker(target, { cloneToken: 't', identity: { normalized: 'N' } })).verified, false);
});

test('evaluateWriteGate is closed by default and lists blockers', () => {
  const c = loadConfig({});
  const gate = evaluateWriteGate(c, null, targetIdentity(c));
  assert.equal(gate.allowed, false);
  assert.ok(gate.blockers.some((b) => /MIGRATION_ALLOW_WRITES/.test(b)));
  assert.ok(gate.blockers.some((b) => /MIGRATION_ALLOWED_TARGET_IDS is empty/.test(b)));
  assert.ok(gate.blockers.some((b) => /MIGRATION_CLONE_ATTESTATION/.test(b)));
  // The operator assertions default to false and MUST block.
  assert.ok(gate.blockers.some((b) => /MIGRATION_BACKUP_HASH_VERIFIED/.test(b)));
  assert.ok(gate.blockers.some((b) => /MIGRATION_DECISIONS_APPROVED/.test(b)));
  assert.ok(gate.blockers.some((b) => /MIGRATION_DRY_RUN_REVIEWED/.test(b)));
});

test('evaluateWriteGate blocks a live-looking db name even when allowlisted', () => {
  const c = {
    writesRequested: true,
    cloneToken: 't',
    cloneAttestationRef: 'att',
    allowedTargetIds: [],
    targetUri: 'mongodb://h/uniconnect',
    targetDbName: 'uniconnect',
    backupHashVerified: true,
    decisionsApproved: true,
    dryRunReviewed: true,
  };
  const identity = targetIdentity(c);
  c.allowedTargetIds = [identity.normalized];
  const gate = evaluateWriteGate(c, { verified: true }, identity);
  assert.equal(gate.allowed, false);
  assert.ok(gate.blockers.some((b) => /looks like the live\/dev database/.test(b)));
});

test('evaluateWriteGate opens only when every positive control matches', () => {
  const c = {
    writesRequested: true,
    cloneToken: 't',
    cloneAttestationRef: 'att',
    allowedTargetIds: [],
    targetUri: 'mongodb://h/db',
    targetDbName: 'db',
    backupHashVerified: true,
    decisionsApproved: true,
    dryRunReviewed: true,
  };
  const identity = targetIdentity(c);
  c.allowedTargetIds = [identity.normalized];
  const gate = evaluateWriteGate(c, { verified: true }, identity);
  assert.equal(gate.allowed, true);
  assert.deepEqual(gate.blockers, []);
});

test('each operator assertion is independently required', () => {
  const base = {
    writesRequested: true,
    cloneToken: 't',
    cloneAttestationRef: 'att',
    allowedTargetIds: [],
    targetUri: 'mongodb://h/db',
    targetDbName: 'db',
    backupHashVerified: true,
    decisionsApproved: true,
    dryRunReviewed: true,
  };
  const identity = targetIdentity(base);
  base.allowedTargetIds = [identity.normalized];

  for (const [flag, pattern] of [
    ['backupHashVerified', /MIGRATION_BACKUP_HASH_VERIFIED/],
    ['decisionsApproved', /MIGRATION_DECISIONS_APPROVED/],
    ['dryRunReviewed', /MIGRATION_DRY_RUN_REVIEWED/],
  ]) {
    const c = { ...base, [flag]: false };
    const gate = evaluateWriteGate(c, { verified: true }, identity);
    assert.equal(gate.allowed, false, `${flag}=false must block`);
    assert.ok(gate.blockers.some((b) => pattern.test(b)), `${flag} must report its own blocker`);
  }

  // A non-boolean truthy string is NOT an assertion. Only the exact value
  // produced by the env parser may pass.
  const c = { ...base, backupHashVerified: 'verified' };
  assert.equal(evaluateWriteGate(c, { verified: true }, identity).allowed, false);
});

test('assertWritesAllowed throws a coded WriteBlockedError and is closed by default', () => {
  const c = loadConfig({});
  assert.throws(
    () => assertWritesAllowed(c, null, targetIdentity(c)),
    (e) => e instanceof WriteBlockedError && e.code === 'WRITE_BLOCKED',
  );
});

test('capabilities never claims source or write availability', () => {
  const cap = capabilities(loadConfig({ MONGODB_URI: 'mongodb://h/db', MONGODB_DB: 'db' }));
  assert.equal(cap.sourceRead.available, false);
  assert.equal(cap.targetWrite.available, false);
  assert.equal(cap.cloneVerified, false);
  assert.equal(cap.targetRead.available, true);
});
