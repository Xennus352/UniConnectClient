// ============================================================================
// LOSSLESS PRE-IMAGE STORE -- durability, integrity and recovery.
//
// These tests are OFFLINE: they use a real filesystem but no database. The
// store's job is to make an update recoverable, so every test here asks the
// same question: after the write, can the ORIGINAL document be produced again,
// bit for bit, including BSON types that JSON would flatten?
// ============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ObjectId, Long, Decimal128, Binary } from 'mongodb';

import {
  createPreImageStore,
  PreImageError,
  PreImageVerificationError,
  preImageFileName,
} from '../pre-image-store.mjs';

const ROOT = path.join('D:', 'OpenCode', 'tmp', 'opencode', 'pre-image-tests');

function freshDir() {
  const dir = path.join(ROOT, randomBytes(6).toString('hex'));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

/** A document containing exactly the types a JSON round-trip would destroy. */
function richDoc() {
  return {
    _id: new ObjectId('6510f7a2c9e77c0012ab34cd'),
    email: 'ada@example.edu',
    isActive: true,
    createdAt: new Date('2026-01-02T03:04:05.678Z'),
    bigNumber: Long.fromString('9007199254740993'),
    price: Decimal128.fromString('123.4500'),
    binary: new Binary(Buffer.from([0, 1, 2, 255])),
    nested: { list: [1, 2, { deep: null }], empty: {}, flag: false },
    nothing: null,
  };
}

test('capture stores a LOSSLESS pre-image and proves it by reading it back', () => {
  const dir = freshDir();
  try {
    const store = createPreImageStore({ dir });
    const doc = richDoc();
    const pre = store.capture({ collection: 'users', id: String(doc._id), doc });

    assert.equal(pre.lossless, true);
    assert.equal(pre.id, String(doc._id));
    assert.ok(pre.bytes > 0);
    assert.match(pre.hash, /^[0-9a-f]{64}$/);
    assert.ok(fs.existsSync(pre.file), 'the artefact must exist on disk');

    // Read back and compare TYPE BY TYPE. This is the property that makes the
    // store lossless, and the reason it is BSON rather than JSON.
    const back = store.read({ collection: 'users', id: String(doc._id) }).doc;
    assert.ok(back._id instanceof ObjectId, 'ObjectId must survive');
    assert.equal(back._id.toHexString(), doc._id.toHexString());
    assert.ok(back.createdAt instanceof Date, 'Date must survive as a Date');
    assert.equal(back.createdAt.toISOString(), doc.createdAt.toISOString());
    assert.ok(Long.isLong(back.bigNumber), 'Long must survive as a Long');
    assert.equal(back.bigNumber.toString(), '9007199254740993');
    assert.ok(back.price instanceof Decimal128, 'Decimal128 must survive');
    assert.equal(back.price.toString(), '123.4500');
    assert.ok(back.binary instanceof Binary, 'Binary must survive');
    assert.deepEqual([...back.binary.buffer], [0, 1, 2, 255]);
    assert.deepEqual(back.nested, doc.nested);
    assert.equal(back.nothing, null);
    assert.equal(back.email, doc.email);
  } finally {
    cleanup(dir);
  }
});

test('restore yields the ORIGINAL document, not a JSON approximation', () => {
  const dir = freshDir();
  try {
    const store = createPreImageStore({ dir });
    const doc = richDoc();
    store.capture({ collection: 'users', id: String(doc._id), doc });
    const restored = store.restore({ collection: 'users', id: String(doc._id) });
    assert.equal(restored.verified, true);
    assert.ok(restored.doc._id instanceof ObjectId);
    assert.ok(restored.doc.createdAt instanceof Date);
    assert.ok(Long.isLong(restored.doc.bigNumber));
  } finally {
    cleanup(dir);
  }
});

test('a tampered pre-image FAILS verification (never silently restores)', () => {
  const dir = freshDir();
  try {
    const store = createPreImageStore({ dir });
    const doc = richDoc();
    const pre = store.capture({ collection: 'users', id: 'u1', doc });

    // Flip one byte in the middle of the BSON.
    const bytes = fs.readFileSync(pre.file);
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    fs.writeFileSync(pre.file, bytes);

    const res = store.verify({ collection: 'users', id: 'u1' });
    assert.equal(res.ok, false);
    assert.match(res.reason, /checksum|modified|truncated/);
    assert.throws(
      () => store.read({ collection: 'users', id: 'u1' }),
      PreImageVerificationError,
    );
  } finally {
    cleanup(dir);
  }
});

test('a truncated pre-image FAILS verification', () => {
  const dir = freshDir();
  try {
    const store = createPreImageStore({ dir });
    const pre = store.capture({ collection: 'users', id: 'u1', doc: richDoc() });
    fs.writeFileSync(pre.file, fs.readFileSync(pre.file).subarray(0, 10));
    const res = store.verify({ collection: 'users', id: 'u1' });
    assert.equal(res.ok, false);
    assert.match(res.reason, /checksum|modified|truncated/);
  } finally {
    cleanup(dir);
  }
});

test('a missing checksum sidecar FAILS verification', () => {
  const dir = freshDir();
  try {
    const store = createPreImageStore({ dir });
    const pre = store.capture({ collection: 'users', id: 'u1', doc: richDoc() });
    fs.rmSync(`${pre.file}.sha256`);
    const res = store.verify({ collection: 'users', id: 'u1' });
    assert.equal(res.ok, false);
    assert.match(res.reason, /checksum sidecar/);
  } finally {
    cleanup(dir);
  }
});

test('a pre-image that was never captured FAILS verification', () => {
  const dir = freshDir();
  try {
    const store = createPreImageStore({ dir });
    const res = store.verify({ collection: 'users', id: 'never-captured' });
    assert.equal(res.ok, false);
    assert.match(res.reason, /no pre-image is stored/);
  } finally {
    cleanup(dir);
  }
});

test('verification against a DIFFERENT expectation fails', () => {
  const dir = freshDir();
  try {
    const store = createPreImageStore({ dir });
    const pre = store.capture({ collection: 'users', id: 'u1', doc: richDoc() });
    const res = store.verify({ collection: 'users', id: 'u1', expectedHash: 'f'.repeat(64) });
    assert.equal(res.ok, false);
    assert.match(res.reason, /does not match the hash recorded/);
    // The correct hash still passes.
    assert.equal(store.verify({ collection: 'u1', id: 'u1' }).ok, false, 'wrong collection');
    assert.equal(store.verify({ collection: 'users', id: 'u1', expectedHash: pre.hash }).ok, true);
  } finally {
    cleanup(dir);
  }
});

test('the filename is deterministic and safe for ANY id', () => {
  assert.equal(preImageFileName('users', 'a/b'), preImageFileName('users', 'a/b'));
  assert.notEqual(preImageFileName('users', 'a'), preImageFileName('users', 'b'));
  const evil = preImageFileName('users', '../../etc/passwd');
  assert.ok(!evil.includes('/') && !evil.includes('\\'), 'a separator must never survive');
  assert.match(evil, /\.bson$/);
});

test('the store REFUSES to escape its configured directory', () => {
  const dir = freshDir();
  try {
    const store = createPreImageStore({ dir });
    assert.throws(
      () => store.capture({ collection: '../escape', id: 'x', doc: { a: 1 } }),
      PreImageError,
    );
    assert.throws(() => createPreImageStore({ dir: '' }), PreImageError);
  } finally {
    cleanup(dir);
  }
});

test('capture rejects a non-document and a missing id', () => {
  const dir = freshDir();
  try {
    const store = createPreImageStore({ dir });
    assert.throws(() => store.capture({ collection: 'users', id: 'x', doc: null }), PreImageError);
    assert.throws(() => store.capture({ collection: 'users', id: 'x', doc: [1, 2] }), PreImageError);
    assert.throws(() => store.capture({ collection: 'users', id: undefined, doc: {} }), PreImageError);
  } finally {
    cleanup(dir);
  }
});

test('a re-capture overwrites the earlier pre-image with the newer state', () => {
  const dir = freshDir();
  try {
    const store = createPreImageStore({ dir });
    const first = store.capture({ collection: 'users', id: 'u1', doc: { _id: 'u1', v: 1 } });
    const second = store.capture({ collection: 'users', id: 'u1', doc: { _id: 'u1', v: 2 } });
    assert.equal(first.file, second.file, 'the same identity maps to the same artefact');
    assert.notEqual(first.hash, second.hash);
    assert.equal(store.read({ collection: 'users', id: 'u1' }).doc.v, 2);
  } finally {
    cleanup(dir);
  }
});

test('list() enumerates every captured pre-image for a recovery sweep', () => {
  const dir = freshDir();
  try {
    const store = createPreImageStore({ dir });
    store.capture({ collection: 'users', id: 'u1', doc: { _id: 'u1' } });
    store.capture({ collection: 'users', id: 'u2', doc: { _id: 'u2' } });
    store.capture({ collection: 'staff', id: 's1', doc: { _id: 's1' } });
    const found = store.list();
    assert.equal(found.length, 3);
    assert.deepEqual(found.map((f) => f.collection).sort(), ['staff', 'users', 'users']);
  } finally {
    cleanup(dir);
  }
});
