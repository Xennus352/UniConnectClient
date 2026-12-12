// Pure offline tests for manifest scope, path safety, parsing and pre-image policy.
// Uses only the local filesystem in the OS temp directory; no database.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertSafeSegment,
  newRunId,
  Manifest,
  ALLOWED_ACTIONS,
  preImageCapability,
  savePreImage,
  PreImageBlockedError,
  ROLLBACK_NOT_IMPLEMENTED,
  canDeleteInsert,
  canRestoreUpdate,
  manifestScope,
} from '../manifest.mjs';
import { docHash } from '../canonical.mjs';

const SCOPE = { environmentFingerprint: 'fp-1', targetIdentity: 'mongodb://h/db', dbName: 'db', collections: ['users'] };
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'uniconnect-manifest-'));

function newManifest(over = {}) {
  return new Manifest({ dir: tmpRoot, runId: 'r1', phase: 'P1', scope: SCOPE, ...over });
}

test('assertSafeSegment rejects traversal, separators, NUL and leading dots', () => {
  assert.equal(assertSafeSegment('P1'), 'P1');
  assert.equal(assertSafeSegment('run-2026'), 'run-2026');
  for (const bad of ['..', '../x', 'a/b', 'a\\b', '.hidden', '', 'a\u0000b', 'x'.repeat(65)]) {
    assert.throws(() => assertSafeSegment(bad), /unsafe|non-empty/, `expected reject for ${JSON.stringify(bad)}`);
  }
  assert.throws(() => assertSafeSegment('a..b'), /path traversal/);
});

test('newRunId produces a safe id', () => {
  const id = newRunId('run', new Date('2026-10-19T12:00:00.000Z'));
  assert.equal(id, 'run-2026-10-19T12-00-00-000');
  assert.doesNotThrow(() => assertSafeSegment(id));
});

test('Manifest requires a scope and keeps its file inside the runs dir', () => {
  assert.throws(() => new Manifest({ dir: tmpRoot, runId: 'r1', phase: 'P1' }), /scope is required/);
  assert.throws(
    () => new Manifest({ dir: tmpRoot, runId: 'r1', phase: 'P1', scope: { dbName: 'db' } }),
    /environmentFingerprint/,
  );
  const m = newManifest();
  assert.ok(m.file.startsWith(m.dir));
  assert.ok(path.basename(m.file).startsWith('r1__P1'));
});

test('record accepts an in-scope entry and rejects out-of-scope entries', () => {
  const m = newManifest();
  const base = { runId: 'r1', phase: 'P1', environmentFingerprint: 'fp-1', collection: 'users', action: 'insert' };
  assert.equal(m.record({ ...base, targetId: 'a' }).recorded, true);

  assert.throws(() => m.record({ ...base, runId: 'other', targetId: 'b' }), (e) => e.code === 'MANIFEST_ENTRY_REJECTED');
  assert.throws(() => m.record({ ...base, phase: 'P2', targetId: 'c' }), (e) => e.code === 'MANIFEST_ENTRY_REJECTED');
  assert.throws(
    () => m.record({ ...base, environmentFingerprint: 'other', targetId: 'd' }),
    (e) => e.code === 'MANIFEST_ENTRY_REJECTED',
  );
  assert.throws(() => m.record({ ...base, action: 'destroy', targetId: 'e' }), (e) => e.code === 'MANIFEST_ENTRY_REJECTED');
  assert.throws(
    () => m.record({ ...base, collection: 'secrets', targetId: 'f' }),
    (e) => e.code === 'MANIFEST_ENTRY_REJECTED',
  );
});

test('record rejects duplicates but does not persist when disabled', () => {
  const m = newManifest();
  const entry = { runId: 'r1', phase: 'P1', environmentFingerprint: 'fp-1', collection: 'users', action: 'insert', targetId: 'a' };
  assert.equal(m.record(entry).persisted, false);
  assert.throws(() => m.record(entry), (e) => e.code === 'MANIFEST_DUPLICATE');
  assert.equal(fs.existsSync(m.file), false, 'disabled manifest must not write a file');
});

test('ALLOWED_ACTIONS is a small closed set', () => {
  assert.deepEqual([...ALLOWED_ACTIONS], ['insert', 'update', 'skip']);
});

test('entries() preserves earlier valid records and reports a truncated tail', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uniconnect-manifest-'));
  const file = path.join(dir, 'r1__P1.jsonl');
  const good = JSON.stringify({ collection: 'users', action: 'insert' });
  fs.writeFileSync(file, `${good}\n${'{"collection":"use'}`);
  const m = new Manifest({ dir, runId: 'r1', phase: 'P1', scope: SCOPE });
  const parsed = m.entries();
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.malformed.length, 0);
});

test('entries() reports a malformed middle line but keeps valid ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uniconnect-manifest-'));
  const file = path.join(dir, 'r1__P1.jsonl');
  const good = JSON.stringify({ collection: 'users', action: 'insert' });
  fs.writeFileSync(file, `${good}\nnot-json\n${good}\n`);
  const m = new Manifest({ dir, runId: 'r1', phase: 'P1', scope: SCOPE });
  const parsed = m.entries();
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.malformed.length, 1);
  assert.deepEqual(m.duplicates(), ['users|||insert']);
});

test('pre-images are denied and savePreImage always throws', () => {
  assert.equal(preImageCapability().available, false);
  assert.throws(() => savePreImage(), (e) => e instanceof PreImageBlockedError && e.code === 'PRE_IMAGE_BLOCKED');
  assert.equal(ROLLBACK_NOT_IMPLEMENTED.implemented, false);
});

test('canDeleteInsert only passes with a proven pre-existence and matching post-state', () => {
  const currentDoc = { _id: 'x', a: 1 };
  const postHash = docHash(currentDoc);
  const ok = canDeleteInsert({
    entry: { action: 'insert' },
    preExistence: { checked: true, existedBefore: false },
    currentDoc,
    expectedPostHash: postHash,
  });
  assert.equal(ok.ok, true);

  assert.equal(canDeleteInsert({}).ok, false);
  assert.equal(
    canDeleteInsert({ entry: { action: 'insert' }, preExistence: { checked: true, existedBefore: true }, currentDoc, expectedPostHash: postHash }).ok,
    false,
  );
  assert.equal(
    canDeleteInsert({ entry: { action: 'insert' }, preExistence: { checked: true, existedBefore: false }, currentDoc: { _id: 'x', a: 2 }, expectedPostHash: docHash(currentDoc) }).ok,
    false,
  );
});

test('canRestoreUpdate refuses redacted/non-lossless pre-images', () => {
  const currentDoc = { _id: 'x', a: 1 };
  const expectedPostHash = docHash(currentDoc);
  const entry = { action: 'update' };

  assert.equal(canRestoreUpdate({ entry, preImage: { lossless: false }, currentDoc, expectedPostHash }).ok, false);
  assert.equal(canRestoreUpdate({ entry, preImage: null, currentDoc, expectedPostHash }).ok, false);

  const ok = canRestoreUpdate({ entry, preImage: { lossless: true }, currentDoc, expectedPostHash });
  assert.equal(ok.ok, true);

  const tampered = canRestoreUpdate({ entry, preImage: { lossless: true }, currentDoc: { _id: 'x', a: 2 }, expectedPostHash });
  assert.equal(tampered.ok, false);
  assert.ok(tampered.reasons.some((r) => /compare-and-swap/.test(r)));
});

test('manifestScope requires identity hash and db name and stores no credentials', () => {
  assert.throws(() => manifestScope({ identity: {}, dbName: 'db' }), /identity fingerprint/);
  assert.throws(() => manifestScope({ identity: { hash: 'h' }, dbName: '' }), /database name/);
  const scope = manifestScope({ identity: { hash: 'h', label: 'mongodb://h/db' }, dbName: 'db', collections: ['b', 'a'] });
  assert.equal(scope.environmentFingerprint, 'h');
  assert.deepEqual(scope.collections, ['a', 'b']);
  assert.equal(JSON.stringify(scope).includes('mongodb://h/db'), true);
});

test('docHash is used for post-state comparison', () => {
  assert.equal(docHash({ a: 1, b: 2 }), docHash({ b: 2, a: 1 }));
});
