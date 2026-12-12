// Pure offline tests for canonical serialisation + document hashing.
// No database, no network.

import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, docHash } from '../canonical.mjs';

test('canonicalize is stable across object key insertion order', () => {
  assert.equal(docHash({ a: 1, b: 2 }), docHash({ b: 2, a: 1 }));
});

test('nested key changes affect the hash', () => {
  const a = { _id: 'x', profile: { city: 'A' } };
  const b = { _id: 'x', profile: { city: 'B' } };
  assert.notEqual(docHash(a), docHash(b));
});

test('array order and length affect the hash', () => {
  assert.notEqual(docHash({ m: [1, 2] }), docHash({ m: [2, 1] }));
  assert.notEqual(docHash({ m: [1, 2] }), docHash({ m: [1, 2, 3] }));
});

test('nested membership content affects the hash (old top-level replacer bug)', () => {
  const a = { _id: 'g1', members: [{ assignmentId: 'a1', role: 'LECTURER' }] };
  const b = { _id: 'g1', members: [{ assignmentId: 'a2', role: 'ASSISTANT' }] };
  assert.notEqual(docHash(a), docHash(b));
});

test('array element nested key changes affect the hash', () => {
  const a = { m: [{ x: 1 }] };
  const b = { m: [{ x: 2 }] };
  assert.notEqual(docHash(a), docHash(b));
});

test('different BSON/number types are not conflated', () => {
  assert.notEqual(docHash({ n: 1 }), docHash({ n: '1' }));
  assert.notEqual(docHash({ n: 1 }), docHash({ n: { _bsontype: 'Long', toBigInt: () => 1n } }));
  assert.notEqual(docHash({ n: { _bsontype: 'Int32', value: 1 } }), docHash({ n: { _bsontype: 'Double', value: 1 } }));
  assert.notEqual(docHash({ n: 1 }), docHash({ n: { _bsontype: 'Int32', value: 1 } }));
});

test('ObjectId-like values hash by hex, not by string form', () => {
  const oid = { _bsontype: 'ObjectId', toHexString: () => '507f1f77bcf86cd799439011' };
  assert.notEqual(docHash({ id: oid }), docHash({ id: '507f1f77bcf86cd799439011' }));
  assert.equal(docHash({ id: oid }), docHash({ id: { _bsontype: 'ObjectId', toHexString: () => '507f1f77bcf86cd799439011' } }));
});

test('Date values hash by ISO time', () => {
  const a = new Date('2026-01-01T00:00:00.000Z');
  const b = new Date('2026-01-02T00:00:00.000Z');
  assert.notEqual(docHash({ d: a }), docHash({ d: b }));
  assert.equal(docHash({ d: new Date('2026-01-01T00:00:00.000Z') }), docHash({ d: a }));
});

test('null, undefined and missing keys are distinct', () => {
  assert.notEqual(canonicalize({ a: null }), canonicalize({ a: undefined }));
  assert.notEqual(canonicalize({ a: null }), canonicalize({}));
});

test('numeric edge cases are encoded distinctly', () => {
  assert.notEqual(canonicalize({ n: 0 }), canonicalize({ n: -0 }));
  assert.notEqual(canonicalize({ n: Number.NaN }), canonicalize({ n: 0 }));
  assert.equal(canonicalize({ n: Number.NaN }), canonicalize({ n: Number.NaN }));
});

test('Buffer values hash by content', () => {
  assert.notEqual(docHash({ b: Buffer.from('ab') }), docHash({ b: Buffer.from('ac') }));
  assert.equal(docHash({ b: Buffer.from('ab') }), docHash({ b: Buffer.from('ab') }));
});

test('cycles do not throw', () => {
  const a = { name: 'x' };
  a.self = a;
  assert.doesNotThrow(() => docHash(a));
  assert.equal(typeof docHash(a), 'string');
});

test('deeply nested structures are covered', () => {
  const a = { l1: { l2: { l3: { l4: { v: 'x' } } } } };
  const b = { l1: { l2: { l3: { l4: { v: 'y' } } } } };
  assert.notEqual(docHash(a), docHash(b));
});
