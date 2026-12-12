// ============================================================================
// PostgreSQL (Neon) SOURCE access -- fail-closed, read-only.
//
// Defence in depth (in order of authority):
//   1. An externally provisioned READ-ONLY database role. This is the only
//      control that actually guarantees read-only, and it CANNOT be verified
//      from static analysis. It must be asserted by the operator via
//      MIGRATION_SOURCE_READONLY_ROLE=verified.
//   2. `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY` -- applies to the
//      whole session, so a caller cannot escape by issuing ROLLBACK and then a
//      write in the next implicit transaction.
//   3. `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY` plus a
//      runtime assertion on `current_setting('transaction_read_only')`.
//   4. A conservative single-statement guard (`sql-guard.mjs`) applied to every
//      caller-supplied statement. This is DEFENCE IN DEPTH, NOT A PROOF.
//
// The raw `pg` client is never returned. The only caller surface is `select()`.
// Access is unavailable by default.
//
// This module performs NO connection at import time.
// ============================================================================

import pg from 'pg';
import { assertStatementAllowed } from './sql-guard.mjs';
import { sanitizeError, uriLabel } from './redact.mjs';

export const SOURCE_BLOCKED_CODE = 'SOURCE_BLOCKED';

export class SourceBlockedError extends Error {
  constructor(blockers) {
    super(`SOURCE BLOCKED: ${blockers.join('; ')}`);
    this.name = 'SourceBlockedError';
    this.code = SOURCE_BLOCKED_CODE;
    this.blockers = blockers;
  }
}

const READ_ONLY_ASSERTION =
  "SELECT current_setting('transaction_read_only') AS txn_read_only, "
  + "current_setting('default_transaction_read_only') AS default_read_only";

/**
 * Static capability description. No connection is made.
 * @returns {{ available: boolean, blockers: string[], notes: string[], label: string }}
 */
export function sourceCapability(config) {
  const blockers = [];
  const notes = [];
  if (!config || !config.sourceUri) blockers.push('source connection string is not set (NEON_DATABASE_URL)');
  if (!config || !config.sourceAccessRequested) {
    blockers.push('source access is disabled by default (set MIGRATION_SOURCE_ACCESS=enabled to request it)');
  }
  if (!config || !config.sourceRoleVerified) {
    blockers.push('no externally provisioned read-only role has been asserted (MIGRATION_SOURCE_READONLY_ROLE=verified)');
  }
  notes.push('static analysis CANNOT prove the database role or grants are read-only');
  notes.push('role read-only status must be verified out of band before any real use');
  return {
    available: blockers.length === 0,
    blockers,
    notes,
    label: uriLabel(config && config.sourceUri),
  };
}

/**
 * Open a session that is read-only at the session level, not merely inside one
 * transaction. Throws SourceBlockedError when the capability is not available.
 * @returns {Promise<{ label: string, select(sql: string, params?: unknown[]): Promise<any>, close(): Promise<void> }>}
 */
export async function openSourceReadOnly(config) {
  const capability = sourceCapability(config);
  if (!capability.available) throw new SourceBlockedError(capability.blockers);

  const client = new pg.Client({
    connectionString: config.sourceUri,
    application_name: 'uniconnect-migration-readonly',
  });
  await client.connect();

  let closed = false;
  const raw = (text, values) => client.query({ text, values: values ?? [] });

  try {
    await raw('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
    await raw('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await raw(READ_ONLY_ASSERTION);
    const row = result && result.rows && result.rows[0];
    if (!row || row.txn_read_only !== 'on' || row.default_read_only !== 'on') {
      throw new Error('read-only session could not be established');
    }
  } catch (err) {
    try {
      await client.end();
    } catch {
      /* ignore secondary failure */
    }
    throw new Error(`source read-only session could not be established: ${sanitizeError(err)}`);
  }

  return {
    label: uriLabel(config.sourceUri),
    /** The ONLY caller-facing query surface. Rejects anything but a single read statement. */
    async select(sql, params) {
      const statement = assertStatementAllowed(sql);
      return raw(statement, params);
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        await raw('ROLLBACK');
      } catch {
        /* ignore */
      }
      try {
        await client.end();
      } catch {
        /* ignore */
      }
    },
  };
}

/** Count rows in a source table using a validated identifier (never raw `where`). */
export async function countRows(source, table) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(String(table))) {
    throw new Error('invalid table identifier');
  }
  const result = await source.select(`SELECT count(*)::bigint AS count FROM ${table}`);
  const row = result && result.rows && result.rows[0];
  return Number(row ? row.count : 0);
}

/** List base tables for a schema. */
export async function listSourceTables(source, schema = 'public') {
  const result = await source.select(
    "SELECT table_name FROM information_schema.tables "
    + "WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name",
    [schema],
  );
  return (result.rows || []).map((r) => r.table_name);
}

/**
 * Read every row of one source table.
 *
 * The table name is validated against the same identifier pattern `countRows`
 * uses, because it is interpolated: PostgreSQL cannot bind an identifier, and
 * the sql-guard would reject a statement built from untrusted text. `ORDER BY`
 * is applied to the table's PRIMARY KEY columns when supplied, so two reads of
 * an unchanged table return rows in the same order and a plan is reproducible.
 *
 * No `WHERE` clause is accepted. A caller needing a subset must filter in memory,
 * which keeps this function incapable of expressing a targeted read of one row.
 *
 * @param {{select:Function}} source
 * @param {string} table
 * @param {{orderBy?:string[]}} [options]
 */
export async function readAllRows(source, table, { orderBy = [] } = {}) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(String(table))) {
    throw new Error('invalid table identifier');
  }
  const cols = (Array.isArray(orderBy) ? orderBy : [])
    .filter((c) => /^[a-z_][a-z0-9_]{0,62}$/i.test(String(c)));
  const order = cols.length > 0 ? ` ORDER BY ${cols.join(', ')}` : '';
  const result = await source.select(`SELECT * FROM ${table}${order}`);
  return result.rows || [];
}

// ============================================================================
// EFFECTIVE-PRIVILEGE VERIFICATION -- read-only, fail-closed, defence in depth.
//
// `openSourceReadOnly()` forces a READ ONLY session, which is a *behavioural*
// control: it makes writes fail. It does NOT prove the role lacks write grants.
// The operator asserts the role is read-only via
// MIGRATION_SOURCE_READONLY_ROLE=verified, and sourceCapability() explicitly
// notes that "static analysis CANNOT prove the database role or grants are
// read-only". This check closes that gap independently: it reads the EFFECTIVE
// grants from pg_catalog for every base table in the schema and fails closed if
// the role can write in any way, even though the session is READ ONLY.
//
// It issues no writes of its own; the only statement is a SELECT over
// pg_catalog, and it runs through the same sql-guard as every other caller.
// ============================================================================

/** Any of these on a base table means the role is not read-only. */
export const WRITE_PRIVILEGES = ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];

/**
 * Read-only pg_catalog query for effective table privileges.
 *
 * The privilege names are BOUND PARAMETERS, deliberately: sql-guard.mjs forbids
 * write keywords anywhere in the statement (including inside string literals),
 * which is the correct behaviour. Binding them keeps the guard fully intact
 * instead of carving out an exception for an "internal" query, and it means the
 * statement text can never be made to name a privilege it was not meant to.
 * @param {string} schema
 * @param {string[]} privileges one entry per can_* column, in the order below
 */
export const PRIVILEGE_CHECK_SQL =
  'SELECT n.nspname AS schema, c.relname AS table_name, c.relkind AS relkind, '
  + 'has_table_privilege(c.oid, $2) AS can_select, '
  + 'has_table_privilege(c.oid, $3) AS can_insert, '
  + 'has_table_privilege(c.oid, $4) AS can_update, '
  + 'has_table_privilege(c.oid, $5) AS can_delete, '
  + 'has_table_privilege(c.oid, $6) AS can_truncate, '
  + 'has_table_privilege(c.oid, $7) AS can_references, '
  + 'has_table_privilege(c.oid, $8) AS can_trigger '
  + 'FROM pg_catalog.pg_class c '
  + 'JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace '
  + "WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'm') "
  + 'ORDER BY c.relname';

/** Bound-parameter order for PRIVILEGE_CHECK_SQL ($2..$8). */
export const PRIVILEGE_PARAMS = ['SELECT', ...WRITE_PRIVILEGES];

// ----------------------------------------------------------------------------
// SECOND AND THIRD INDEPENDENT CHECKS.
//
// The operator is explicit that `default_transaction_read_only = on` is NOT by
// itself proof that an account cannot write -- correct: it is a *behavioural*
// control that only makes writes fail inside this session. The table query
// above closes most of that gap, but it is scoped to one schema and to base
// tables. These two statements close the remainder:
//
//   * ROLE_CHECK_SQL     -- role attributes. `has_table_privilege()` already
//     returns true for a superuser (so a superuser is caught by the table
//     query anyway), but reading the attributes directly means the verdict does
//     not depend on there being tables to inspect, and it surfaces CREATEROLE /
//     CREATEDB / BYPASSRLS, which no per-table test reports. A migration reader
//     needs none of them.
//
//   * SCHEMA_CHECK_SQL   -- CREATE on the migration schema is DDL write access
//     to the very schema the migration reads; USAGE is *required* to read it,
//     so its absence is reported as unusable rather than as an offender.
//
//   * SEQUENCE_CHECK_SQL -- USAGE permits nextval() and UPDATE permits setval(),
//     both of which MUTATE source state. PostgreSQL grants no default sequence
//     privilege to PUBLIC (only functions get EXECUTE), so a properly scoped
//     SELECT-only role has neither and this check does not false-block it.
//
// Every privilege name is BOUND, never inlined: sql-guard forbids these words
// anywhere in the statement text, and keeping them as parameters means the
// guard stays fully intact instead of being relaxed for an "internal" query.
// All three statements pass `assertStatementAllowed()` in the test suite.
// ----------------------------------------------------------------------------

/** Role attributes that make a role elevated regardless of any table ACL. */
export const WRITE_ROLE_ATTRIBUTES = ['rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolbypassrls'];

/** Single-row read of the connecting role's attributes. */
export const ROLE_CHECK_SQL =
  'SELECT r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolbypassrls '
  + 'FROM pg_catalog.pg_roles r WHERE r.rolname = current_user';

/**
 * Schema-level privileges. `$1::text` is required: without the cast PostgreSQL
 * cannot choose between has_schema_privilege(oid, text) and (text, text) for
 * two untyped parameters and raises "function ... is not unique".
 */
export const SCHEMA_CHECK_SQL =
  'SELECT has_schema_privilege($1::text, $2) AS can_create, '
  + 'has_schema_privilege($1::text, $3) AS can_usage';

/** Bound-parameter order for SCHEMA_CHECK_SQL ($2..$3). */
export const SCHEMA_PARAMS = ['CREATE', 'USAGE'];

/**
 * Sequence privileges. USAGE -> nextval() advances the sequence; UPDATE ->
 * setval() writes it. Both mutate source state, so both are treated as write
 * grants. SELECT is reported for completeness and is not required.
 */
export const SEQUENCE_CHECK_SQL =
  'SELECT c.relname AS sequence_name, '
  + 'has_sequence_privilege(c.oid, $2) AS can_select, '
  + 'has_sequence_privilege(c.oid, $3) AS can_usage, '
  + 'has_sequence_privilege(c.oid, $4) AS can_update '
  + 'FROM pg_catalog.pg_class c '
  + 'JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace '
  + "WHERE n.nspname = $1 AND c.relkind = 'S' ORDER BY c.relname";

/** Bound-parameter order for SEQUENCE_CHECK_SQL ($2..$4). */
export const SEQUENCE_PARAMS = ['SELECT', 'USAGE', 'UPDATE'];

export const SOURCE_PRIVILEGE_CODE = 'SOURCE_WRITE_PRIVILEGE';

export class SourcePrivilegeError extends Error {
  constructor(verdict) {
    super(`SOURCE ROLE IS NOT READ-ONLY: ${verdict.offenders.join('; ') || verdict.problems.join('; ')}`);
    this.name = 'SourcePrivilegeError';
    this.code = SOURCE_PRIVILEGE_CODE;
    this.offenders = verdict.offenders;
    this.problems = verdict.problems;
  }
}

/**
 * Pure verdict over privilege rows. Deliberately fails closed in two directions:
 * a role that can write, AND a query that produced nothing to check (an empty
 * result means "could not verify", never "verified safe").
 * @param {Array<Record<string, unknown>>} rows
 * @returns {{ok:boolean, offenders:string[], readable:string[], problems:string[], checked:number}}
 */
export function evaluateSourcePrivileges(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const offenders = [];
  const readable = [];
  const problems = [];

  for (const r of list) {
    const label = `${r && r.schema}.${r && r.table_name}`;
    const grants = WRITE_PRIVILEGES.filter((p) => r && r[`can_${p.toLowerCase()}`] === true);
    if (grants.length > 0) offenders.push(`${label} [${grants.join(', ')}]`);
    else if (r && r.can_select === true) readable.push(label);
  }

  if (list.length === 0) {
    problems.push('privilege query returned no base tables; read-only status cannot be verified');
  } else if (readable.length === 0) {
    problems.push('the role cannot SELECT any base table; source access would be unusable');
  }

  return {
    ok: offenders.length === 0 && problems.length === 0,
    offenders,
    readable,
    problems,
    checked: list.length,
  };
}

/**
 * Pure verdict over the role-attribute, schema and sequence results.
 * Fail-closed in both directions again: an elevated role or a write grant is an
 * offender, and a missing/unreadable result is a problem (never "safe").
 * @param {unknown} roleRows rows from ROLE_CHECK_SQL (must be exactly 1)
 * @param {unknown} schemaRows rows from SCHEMA_CHECK_SQL (must be exactly 1)
 * @param {unknown} sequenceRows rows from SEQUENCE_CHECK_SQL (may be 0)
 * @param {string} schema label used in messages
 * @returns {{ok:boolean, offenders:string[], problems:string[], checked:number}}
 */
export function evaluateSourceRole(roleRows, schemaRows, sequenceRows, schema = 'public') {
  const offenders = [];
  const problems = [];
  let checked = 0;

  const role = Array.isArray(roleRows) && roleRows.length === 1 ? roleRows[0] : null;
  if (!role) {
    problems.push(`role attribute query returned ${Array.isArray(roleRows) ? roleRows.length : 'no'} row(s); write status cannot be verified`);
  } else {
    checked += 1;
    for (const attr of WRITE_ROLE_ATTRIBUTES) {
      if (role[attr] === true) offenders.push(`role attribute ${attr}`);
      else if (typeof role[attr] !== 'boolean') problems.push(`role attribute ${attr} could not be read; write status cannot be verified`);
    }
  }

  const schemaRow = Array.isArray(schemaRows) && schemaRows.length === 1 ? schemaRows[0] : null;
  if (!schemaRow) {
    problems.push('schema privilege query returned no single row; write status cannot be verified');
  } else {
    checked += 1;
    if (schemaRow.can_create === true) offenders.push(`schema ${schema} [CREATE]`);
    else if (typeof schemaRow.can_create !== 'boolean') problems.push(`schema CREATE privilege could not be read; write status cannot be verified`);
    if (typeof schemaRow.can_usage !== 'boolean') problems.push(`schema USAGE privilege could not be read; write status cannot be verified`);
    else if (schemaRow.can_usage === false) problems.push(`the role cannot access schema ${schema}; source access would be unusable`);
  }

  if (!Array.isArray(sequenceRows)) {
    problems.push('sequence privilege query returned no result; write status cannot be verified');
  } else {
    for (const s of sequenceRows) {
      const name = `${schema}.${s && s.sequence_name}`;
      // Both flags must be readable booleans before any verdict is possible.
      const readable = Boolean(s)
        && typeof s.can_usage === 'boolean'
        && typeof s.can_update === 'boolean';
      if (!readable) {
        problems.push(`sequence ${name} privileges could not be read; write status cannot be verified`);
      } else {
        checked += 1;
        const grants = [];
        if (s.can_usage === true) grants.push('USAGE');
        if (s.can_update === true) grants.push('UPDATE');
        if (grants.length > 0) offenders.push(`sequence ${name} [${grants.join(', ')}]`);
      }
    }
  }

  return { ok: offenders.length === 0 && problems.length === 0, offenders, problems, checked };
}

/**
 * Combine the table verdict with the role/schema/sequence verdict. Table
 * problems come FIRST so that "no base tables to check" stays the headline
 * reason when nothing at all could be verified.
 * @param {{tables?:unknown, role?:unknown, schema?:unknown, sequences?:unknown, schemaName?:string}} results
 */
export function evaluateSourceAccess(results = {}) {
  const tables = evaluateSourcePrivileges(results.tables);
  const role = evaluateSourceRole(results.role, results.schema, results.sequences, results.schemaName || 'public');
  return {
    ok: tables.ok && role.ok,
    offenders: [...tables.offenders, ...role.offenders],
    problems: [...tables.problems, ...role.problems],
    readable: tables.readable,
    checked: tables.checked,
    roleChecked: role.checked,
  };
}

/**
 * Verify the connected role's effective grants are read-only, independently of
 * the session setting. Runs FOUR read-only queries: base-table DML grants,
 * role attributes, schema privileges and sequence privileges. Throws
 * SourcePrivilegeError (fail-closed) when any write grant is present, when any
 * query fails or returns nothing checkable, or when the role cannot actually
 * read what the migration needs. Call this once, right after
 * openSourceReadOnly(), BEFORE trusting the connection for any reconciliation
 * read.
 *
 * A failed or throwing query is recorded as a problem, never ignored: an
 * unverifiable privilege check is treated exactly like a write grant.
 * @param {{select:Function}} source
 * @param {string} [schema]
 */
export async function verifySourceReadOnlyPrivileges(source, schema = 'public') {
  const jobs = [
    ['tables', PRIVILEGE_CHECK_SQL, [schema, ...PRIVILEGE_PARAMS]],
    ['role', ROLE_CHECK_SQL, []],
    ['schema', SCHEMA_CHECK_SQL, [schema, ...SCHEMA_PARAMS]],
    ['sequences', SEQUENCE_CHECK_SQL, [schema, ...SEQUENCE_PARAMS]],
  ];
  const results = { schemaName: schema };
  for (const [key, sql, params] of jobs) {
    try {
      const r = await source.select(sql, params);
      results[key] = r && Array.isArray(r.rows) ? r.rows : null;
    } catch {
      // Defence in depth: a query we could not run is a query we could not
      // verify with. Set to null so the evaluator raises "cannot be verified".
      results[key] = null;
    }
  }
  const verdict = evaluateSourceAccess(results);
  if (!verdict.ok) throw new SourcePrivilegeError(verdict);
  return verdict;
}
