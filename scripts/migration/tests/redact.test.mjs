// Pure offline tests for log/diagnostic redaction.
// Redaction is for logs only; it is never used to build restore data.

import test from 'node:test';
import assert from 'node:assert/strict';
import { redact, scrubString, sanitizeError, sanitizeErrorObject, uriLabel, sha256Prefix } from '../redact.mjs';

test('email VALUES are scrubbed', () => {
  const out = redact({ email: 'alice@example.com' });
  assert.doesNotMatch(JSON.stringify(out), /alice@example\.com/);
});

test('email-looking unkeyed string values are scrubbed', () => {
  assert.doesNotMatch(scrubString('contact bob@example.com now'), /bob@example\.com/);
});

test('email-looking object KEYS are replaced', () => {
  const out = redact({ 'carol@example.com': { n: 1 } });
  const text = JSON.stringify(out);
  assert.doesNotMatch(text, /carol@example\.com/);
  assert.match(text, /corr:pii:/);
});

test('benign *Name fields are NOT over-redacted, exact `name` is PII', () => {
  const out = redact({ unitName: 'Finance', courseName: 'Calculus', roleName: 'STAFF', name: 'Bob' });
  assert.equal(out.unitName, 'Finance');
  assert.equal(out.courseName, 'Calculus');
  assert.equal(out.roleName, 'STAFF');
  assert.doesNotMatch(String(out.name), /Bob/);
});

test('password-like fields are redacted', () => {
  const out = redact({ password: 'hunter2', passwordHash: '$2b$10$abcdefghijklmnopqrstuv' });
  const text = JSON.stringify(out);
  assert.doesNotMatch(text, /hunter2/);
  assert.doesNotMatch(text, /2b\$10/);
});

test('connection strings, JWTs and key=value secrets are scrubbed', () => {
  const s = scrubString('mongodb://user:pass@host:27017/db token=abc123secret');
  assert.doesNotMatch(s, /user:pass@host/);
  assert.doesNotMatch(s, /abc123secret/);
});

test('uriLabel never reveals hosts or credentials', () => {
  assert.equal(uriLabel('mongodb://user:pass@host:27017/db'), 'mongodb://<redacted>');
  assert.equal(uriLabel('postgresql://u:p@ep-x.neon.tech/db'), 'postgresql://<redacted>');
  assert.equal(uriLabel(''), '(unset)');
});

test('Error objects are reduced to name + redacted message (no stack)', () => {
  const out = redact({ e: new Error('failed for alice@example.com') });
  assert.equal(out.e.name, 'Error');
  assert.doesNotMatch(out.e.message, /alice@example\.com/);
  assert.equal('stack' in out.e, false);
});

test('sanitizeError never leaks payloads and never throws', () => {
  assert.doesNotMatch(sanitizeError('contact a@b.com'), /a@b\.com/);
  assert.match(sanitizeError(new Error('x')), /^Error: x$/);
  assert.equal(sanitizeError(null), '<no error>');
  assert.doesNotThrow(() => sanitizeError({ weird: true }));
  const withCode = new Error('boom');
  withCode.code = 'E1';
  assert.match(sanitizeError(withCode), /\[E1\]/);
  assert.equal(typeof sanitizeErrorObject(new Error('y')).message, 'string');
});

test('fingerprints are labelled correlation pseudonyms and can be disabled', () => {
  const withFp = redact({ email: 'a@b.com' });
  assert.match(String(withFp.email), /corr:pii:/);
  const withoutFp = redact({ email: 'a@b.com' }, { fingerprints: false });
  assert.equal(withoutFp.email, '<redacted-pii>');
});

test('depth is bounded', () => {
  const deep = { a: { b: { c: { d: { e: { f: { g: 'x' } } } } } } };
  const out = redact(deep, { maxDepth: 2 });
  assert.ok(JSON.stringify(out).includes('<max-depth>'));
});

test('sha256Prefix is stable and sized', () => {
  assert.equal(sha256Prefix('x', 4), sha256Prefix('x', 4));
  assert.match(sha256Prefix('x', 4), /^[0-9a-f]{8}$/);
});
