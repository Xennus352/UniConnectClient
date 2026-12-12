// Offline tests for effective-privilege verification (source.mjs).
// Asserts the check fails closed in BOTH directions: a role that can write, and
// a query result that proves nothing. No database is contacted.
//
// Three INDEPENDENT checks are covered, per the operator's gate: the session
// flag (`default_transaction_read_only`) is explicitly NOT accepted as proof
// that an account cannot write -- table grants, role attributes, schema
// privileges and sequence privileges are each verified from pg_catalog.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WRITE_PRIVILEGES,
  PRIVILEGE_CHECK_SQL,
  PRIVILEGE_PARAMS,
  WRITE_ROLE_ATTRIBUTES,
  ROLE_CHECK_SQL,
  SCHEMA_CHECK_SQL,
  SCHEMA_PARAMS,
  SEQUENCE_CHECK_SQL,
  SEQUENCE_PARAMS,
  SOURCE_PRIVILEGE_CODE,
  SourcePrivilegeError,
  evaluateSourcePrivileges,
  evaluateSourceAccess,
  verifySourceReadOnlyPrivileges,
  sourceCapability,
} from '../source.mjs';
import { assertStatementAllowed } from '../sql-guard.mjs';

/** Row factory: default a genuinely read-only role, override one grant at a time. */
const row = (table, extra = {}) => ({
  schema: 'public',
  table_name: table,
  relkind: 'r',
  can_select: true,
  can_insert: false,
  can_update: false,
  can_delete: false,
  can_truncate: false,
  can_references: false,
  can_trigger: false,
  ...extra,
});

test('WRITE_PRIVILEGES covers every write-ish grant on a table', () => {
  assert.deepEqual([...WRITE_PRIVILEGES].sort(), [
    'DELETE', 'INSERT', 'REFERENCES', 'TRIGGER', 'TRUNCATE', 'UPDATE',
  ]);
});

test('the privilege query itself is a single read statement and is parameterised', () => {
  // It must survive the same guard every caller-supplied statement goes through.
  assert.equal(assertStatementAllowed(PRIVILEGE_CHECK_SQL), PRIVILEGE_CHECK_SQL);
  assert.match(PRIVILEGE_CHECK_SQL, /\$1/);
  // Privilege names are BOUND ($2..$8), never inlined -- which is exactly why
  // the guard still accepts it. If someone inlines them, the guard rejects the
  // statement and this test fails, rather than the guard being relaxed.
  for (const p of PRIVILEGE_PARAMS) {
    assert.doesNotMatch(PRIVILEGE_CHECK_SQL, new RegExp(`'${p}'`, 'i'), `${p} must not be inlined`);
  }
  assert.doesNotMatch(PRIVILEGE_CHECK_SQL, /\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER)\b/i);
});

test('PRIVILEGE_PARAMS covers SELECT plus every write privilege, in column order', () => {
  assert.deepEqual(PRIVILEGE_PARAMS, ['SELECT', ...WRITE_PRIVILEGES]);
  assert.equal(PRIVILEGE_PARAMS.length, 7);
});

test('a genuinely read-only role passes', () => {
  const v = evaluateSourcePrivileges([row('users'), row('courses'), row('staff')]);
  assert.equal(v.ok, true);
  assert.deepEqual(v.offenders, []);
  assert.deepEqual(v.problems, []);
  assert.equal(v.checked, 3);
  assert.equal(v.readable.length, 3);
});

test('a single write grant anywhere fails the whole check', () => {
  const v = evaluateSourcePrivileges([
    row('users'),
    row('courses', { can_insert: true }),
    row('staff'),
  ]);
  assert.equal(v.ok, false);
  assert.deepEqual(v.offenders, ['public.courses [INSERT]']);
  // The clean tables must not mask the offending one.
  assert.equal(v.readable.length, 2);
});

test('TRUNCATE-only and TRIGGER-only and REFERENCES-only all fail', () => {
  for (const priv of ['can_truncate', 'can_trigger', 'can_references']) {
    const v = evaluateSourcePrivileges([row('users', { [priv]: true })]);
    assert.equal(v.ok, false, `${priv} must fail the check`);
    assert.equal(v.offenders.length, 1);
    assert.match(v.offenders[0], /\[\w+\]/);
  }
});

test('multiple grants on one table are reported together', () => {
  const v = evaluateSourcePrivileges([row('users', { can_insert: true, can_delete: true })]);
  assert.deepEqual(v.offenders, ['public.users [INSERT, DELETE]']);
});

test('empty result FAILS CLOSED: "could not verify" is never "verified safe"', () => {
  const v = evaluateSourcePrivileges([]);
  assert.equal(v.ok, false);
  assert.deepEqual(v.offenders, []);
  assert.equal(v.problems.length, 1);
  assert.match(v.problems[0], /cannot be verified/);
  assert.equal(v.checked, 0);
});

test('non-array input fails closed too', () => {
  for (const bad of [undefined, null, 'users', 42]) {
    assert.equal(evaluateSourcePrivileges(bad).ok, false);
  }
});

test('tables that cannot be SELECTed are not counted as usable coverage', () => {
  const v = evaluateSourcePrivileges([
    row('users', { can_select: false }),
    row('courses', { can_select: false }),
  ]);
  assert.equal(v.ok, false);
  assert.equal(v.readable.length, 0);
  assert.match(v.problems[0], /cannot SELECT any base table/);
});

test('SourcePrivilegeError carries a stable code plus the offending detail', () => {
  const v = evaluateSourcePrivileges([row('users', { can_update: true })]);
  const err = new SourcePrivilegeError(v);
  assert.equal(err.code, SOURCE_PRIVILEGE_CODE);
  assert.equal(err.code, 'SOURCE_WRITE_PRIVILEGE');
  assert.equal(err.name, 'SourcePrivilegeError');
  assert.deepEqual(err.offenders, ['public.users [UPDATE]']);
  assert.match(err.message, /NOT READ-ONLY/);
});

test('verifySourceReadOnlyPrivileges throws (fail-closed) when writes are possible', async () => {
  const source = {
    select: async () => ({ rows: [row('users', { can_insert: true })] }),
  };
  await assert.rejects(
    () => verifySourceReadOnlyPrivileges(source),
    (e) => e instanceof SourcePrivilegeError && e.code === 'SOURCE_WRITE_PRIVILEGE',
  );
});

/**
 * A faithful mock: every one of the four queries returns the shape it really
 * returns from PostgreSQL. Overridable per query so each new check can be
 * exercised in isolation.
 */
const cleanRole = (extra = {}) => ({
  rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolbypassrls: false, ...extra,
});
const cleanSchema = (extra = {}) => ({ can_create: false, can_usage: true, ...extra });
const cleanSequence = (name, extra = {}) => ({
  sequence_name: name, can_select: true, can_usage: false, can_update: false, ...extra,
});

const mockSource = (overrides = {}, log = []) => ({
  select: async (sql, params) => {
    log.push({ sql, params });
    if (overrides[sql]) return overrides[sql];
    if (sql === PRIVILEGE_CHECK_SQL) return { rows: [row('users'), row('courses')] };
    if (sql === ROLE_CHECK_SQL) return { rows: [cleanRole()] };
    if (sql === SCHEMA_CHECK_SQL) return { rows: [cleanSchema()] };
    if (sql === SEQUENCE_CHECK_SQL) return { rows: [cleanSequence('users_id_seq')] };
    throw new Error('unexpected statement handed to the source');
  },
});

test('verifySourceReadOnlyPrivileges returns the verdict when genuinely read-only', async () => {
  const seen = [];
  const source = mockSource({}, seen);
  const v = await verifySourceReadOnlyPrivileges(source);
  assert.equal(v.ok, true);
  assert.equal(v.checked, 2);
  // Exactly four independent read-only checks are performed, tables first.
  assert.equal(seen.length, 4);
  assert.deepEqual(seen.map((s) => s.sql), [
    PRIVILEGE_CHECK_SQL, ROLE_CHECK_SQL, SCHEMA_CHECK_SQL, SEQUENCE_CHECK_SQL,
  ]);
  // The schema and every privilege name are bound parameters, never interpolated.
  assert.deepEqual(seen[0].params, ['public', ...PRIVILEGE_PARAMS]);
  assert.deepEqual(seen[2].params, ['public', ...SCHEMA_PARAMS]);
  assert.deepEqual(seen[3].params, ['public', ...SEQUENCE_PARAMS]);
  // No privilege name is inlined in any of the four statements.
  for (const { sql } of seen) {
    for (const p of [...PRIVILEGE_PARAMS, ...SCHEMA_PARAMS]) {
      assert.doesNotMatch(sql, new RegExp(`'${p}'`, 'i'), `${p} must not be inlined`);
    }
  }
});

test('all four verification statements survive the read-only SQL guard', () => {
  for (const sql of [PRIVILEGE_CHECK_SQL, ROLE_CHECK_SQL, SCHEMA_CHECK_SQL, SEQUENCE_CHECK_SQL]) {
    assert.equal(assertStatementAllowed(sql), sql);
  }
});

test('every statement is parameterised, with no write keyword inlined', () => {
  assert.match(PRIVILEGE_CHECK_SQL, /\$1/);
  assert.match(ROLE_CHECK_SQL, /current_user/); // bound by definition, no literal role name
  assert.match(SCHEMA_CHECK_SQL, /\$1::text/);
  assert.match(SEQUENCE_CHECK_SQL, /\$1/);
  for (const sql of [PRIVILEGE_CHECK_SQL, SCHEMA_CHECK_SQL, SEQUENCE_CHECK_SQL]) {
    assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|GRANT|REVOKE)\b/i);
  }
});

test('a superuser fails the check even though has_table_privilege would also report it', async () => {
  const e = await verifySourceReadOnlyPrivileges(
    mockSource({ [ROLE_CHECK_SQL]: { rows: [cleanRole({ rolsuper: true })] } }),
  ).then(() => null, (err) => err);
  assert.ok(e instanceof SourcePrivilegeError);
  assert.equal(e.code, SOURCE_PRIVILEGE_CODE);
  assert.ok(e.offenders.some((o) => /rolsuper/.test(o)), `expected rolsuper offender, got ${e.offenders}`);
});

test('every elevated role attribute blocks: superuser, createdb, createrole, bypassrls', async () => {
  for (const attr of WRITE_ROLE_ATTRIBUTES) {
    const e = await verifySourceReadOnlyPrivileges(
      mockSource({ [ROLE_CHECK_SQL]: { rows: [cleanRole({ [attr]: true })] } }),
    ).then(() => null, (err) => err);
    assert.ok(e instanceof SourcePrivilegeError, `${attr} must block`);
    assert.ok(e.offenders.some((o) => o.includes(attr)), `${attr} must appear in offenders`);
  }
});

test('schema CREATE blocks; schema USAGE absence is reported as unusable, not as an offender', async () => {
  const create = await verifySourceReadOnlyPrivileges(
    mockSource({ [SCHEMA_CHECK_SQL]: { rows: [cleanSchema({ can_create: true })] } }),
  ).then(() => null, (e) => e);
  assert.ok(create instanceof SourcePrivilegeError);
  assert.ok(create.offenders.some((o) => /schema public \[CREATE\]/.test(o)));
  assert.deepEqual(create.problems, []);

  const noUsage = await verifySourceReadOnlyPrivileges(
    mockSource({ [SCHEMA_CHECK_SQL]: { rows: [cleanSchema({ can_usage: false })] } }),
  ).then(() => null, (e) => e);
  assert.ok(noUsage instanceof SourcePrivilegeError);
  assert.deepEqual(noUsage.offenders, []);
  assert.ok(noUsage.problems.some((p) => /cannot access schema/.test(p)));
});

test('sequence USAGE (nextval) and UPDATE (setval) both count as writes', async () => {
  for (const extra of [{ can_usage: true }, { can_update: true }, { can_usage: true, can_update: true }]) {
    const e = await verifySourceReadOnlyPrivileges(
      mockSource({ [SEQUENCE_CHECK_SQL]: { rows: [cleanSequence('users_id_seq', extra)] } }),
    ).then(() => null, (err) => err);
    assert.ok(e instanceof SourcePrivilegeError, `${JSON.stringify(extra)} must block`);
    assert.ok(e.offenders.some((o) => /sequence public\.users_id_seq/.test(o)));
  }
});

test('a schema with no sequences is legitimate and does not block', async () => {
  const v = await verifySourceReadOnlyPrivileges(mockSource({ [SEQUENCE_CHECK_SQL]: { rows: [] } }));
  assert.equal(v.ok, true);
  assert.equal(v.roleChecked, 2); // role row + schema row; no sequences to check
});

test('an unreadable privilege flag fails closed rather than defaulting to safe', async () => {
  const e = await verifySourceReadOnlyPrivileges(
    mockSource({ [ROLE_CHECK_SQL]: { rows: [{ rolsuper: false, rolcreatedb: false }] } }), // 2 attributes missing
  ).then(() => null, (err) => err);
  assert.ok(e instanceof SourcePrivilegeError);
  assert.ok(e.problems.some((p) => /could not be read/.test(p)));
});

test('a query that THROWS is treated as unverifiable, never as "no write grants"', async () => {
  const log = [];
  const source = mockSource({ [SEQUENCE_CHECK_SQL]: { rows: [] } }, log);
  const exploding = async (sql, params) => {
    log.push({ sql, params });
    if (sql === SEQUENCE_CHECK_SQL) throw new Error('permission denied for pg_class');
    return source.select(sql, params);
  };
  const e = await verifySourceReadOnlyPrivileges({ select: exploding }).then(() => null, (err) => err);
  assert.ok(e instanceof SourcePrivilegeError);
  assert.ok(e.problems.some((p) => /cannot be verified/.test(p)), 'must fail closed, not pass');
});

test('a role-row that is absent or doubled fails closed', async () => {
  for (const rows of [[], [cleanRole(), cleanRole()]]) {
    const e = await verifySourceReadOnlyPrivileges(
      mockSource({ [ROLE_CHECK_SQL]: { rows } }),
    ).then(() => null, (err) => err);
    assert.ok(e instanceof SourcePrivilegeError);
    assert.ok(e.problems.some((p) => /role attribute query/.test(p)));
  }
});

test('a clean role cannot mask a write grant on one table, and vice versa', async () => {
  // Role-level clean, table-level dirty.
  const a = await verifySourceReadOnlyPrivileges(
    mockSource({ [PRIVILEGE_CHECK_SQL]: { rows: [row('users', { can_delete: true })] } }),
  ).then(() => null, (e) => e);
  assert.ok(a instanceof SourcePrivilegeError);
  assert.deepEqual(a.offenders, ['public.users [DELETE]']);

  // Table-level clean, role-level dirty.
  const b = await verifySourceReadOnlyPrivileges(
    mockSource({ [ROLE_CHECK_SQL]: { rows: [cleanRole({ rolcreaterole: true })] } }),
  ).then(() => null, (e) => e);
  assert.ok(b instanceof SourcePrivilegeError);
  assert.deepEqual(b.offenders, ['role attribute rolcreaterole']);
});

test('evaluateSourceAccess keeps table problems first so the headline reason is stable', () => {
  const v = evaluateSourceAccess({ tables: [], role: [], schema: [], sequences: [], schemaName: 'public' });
  assert.equal(v.ok, false);
  assert.match(v.problems[0], /cannot be verified/);
  assert.equal(v.offenders.length, 0);
});

test('verifySourceReadOnlyPrivileges fails closed on an unusable result', async () => {
  const source = { select: async () => ({ rows: [] }) };
  await assert.rejects(
    () => verifySourceReadOnlyPrivileges(source, 'public'),
    (e) => e instanceof SourcePrivilegeError && /cannot be verified/.test(e.problems[0]),
  );
});

test('the operator flag alone still never proves read-only (capability note stays)', () => {
  // Even fully flagged, sourceCapability() must keep warning that static
  // analysis cannot prove the grants -- the privilege check is what proves it.
  const cap = sourceCapability({
    sourceUri: 'postgres://host/db',
    sourceAccessRequested: true,
    sourceRoleVerified: true,
  });
  assert.equal(cap.available, true);
  assert.ok(cap.notes.some((n) => /CANNOT prove/i.test(n)));
  assert.ok(cap.notes.some((n) => /out of band/.test(n)));
});
