// Pure offline tests for the conservative SQL guard.
// The guard is defence in depth, not a proof; these tests pin its behaviour.

import test from 'node:test';
import assert from 'node:assert/strict';
import { checkStatement, assertStatementAllowed } from '../sql-guard.mjs';

test('a simple SELECT is allowed and returned without its terminator', () => {
  const r = checkStatement('SELECT 1;');
  assert.equal(r.ok, true);
  assert.equal(r.statement, 'SELECT 1');
});

test('WITH ... SELECT is allowed', () => {
  const r = checkStatement('WITH x AS (SELECT 1) SELECT * FROM x');
  assert.equal(r.ok, true);
});

test('SHOW is allowed', () => {
  assert.equal(checkStatement('SHOW search_path').ok, true);
});

test('the reconciliation count SQL used by source.mjs is allowed', () => {
  assert.equal(checkStatement('SELECT count(*)::bigint AS count FROM attendance').ok, true);
});

test('the information_schema probe used by listSourceTables is allowed', () => {
  const sql = "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name";
  assert.equal(checkStatement(sql).ok, true);
});

test('multiple statements are rejected', () => {
  const r = checkStatement('SELECT 1; SELECT 2');
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => /multiple statements/.test(x)));
});

test('SQL comments are rejected', () => {
  assert.equal(checkStatement('SELECT 1 -- hi').ok, false);
  assert.equal(checkStatement('SELECT 1 /* hi */').ok, false);
});

test('only SELECT / WITH / SHOW heads are permitted', () => {
  assert.equal(checkStatement('INSERT INTO t VALUES (1)').ok, false);
  assert.equal(checkStatement('UPDATE t SET a = 1').ok, false);
  assert.equal(checkStatement('DELETE FROM t').ok, false);
});

test('forbidden keywords are rejected even inside an otherwise valid read', () => {
  assert.equal(checkStatement('SELECT 1 FROM t WHERE a = 1; DROP TABLE t').ok, false);
  assert.equal(checkStatement("SELECT * FROM t WHERE a = 'create'").ok, false);
});

test('empty / non-string input is rejected', () => {
  assert.equal(checkStatement('').ok, false);
  assert.equal(checkStatement('   ').ok, false);
  assert.equal(checkStatement(null).ok, false);
  assert.equal(checkStatement(42).ok, false);
});

test('assertStatementAllowed throws a plain coded error and returns the statement', () => {
  assert.equal(assertStatementAllowed('SELECT 1'), 'SELECT 1');
  assert.throws(
    () => assertStatementAllowed('DELETE FROM t'),
    (e) => e.code === 'SQL_GUARD_REJECTED' && Array.isArray(e.reasons),
  );
});
