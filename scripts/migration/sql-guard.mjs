// ============================================================================
// Conservative SQL statement guard (pure; no database, no driver import).
//
// IMPORTANT: this is DEFENCE IN DEPTH, not a proof of read-only.
// It is deliberately conservative and may reject legitimate read queries
// (for example a literal containing the word "create"). That is acceptable:
// the authoritative controls are a read-only database role plus
// `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY`.
//
// A regex cannot prove arbitrary SQL is read-only; this guard exists so that a
// caller cannot trivially smuggle a write or escape the transaction.
// ============================================================================

const FORBIDDEN_WORDS = [
  'insert', 'update', 'delete', 'truncate', 'merge', 'upsert', 'replace',
  'alter', 'drop', 'create', 'grant', 'revoke', 'comment', 'vacuum', 'analyze',
  'analyse', 'reindex', 'cluster', 'copy', 'refresh', 'call', 'do', 'execute',
  'prepare', 'deallocate', 'discard', 'listen', 'notify', 'lock', 'set', 'reset',
  'begin', 'start', 'commit', 'rollback', 'savepoint', 'release', 'abort',
  'declare', 'fetch', 'move', 'import', 'load', 'checkpoint', 'security',
];

const FORBIDDEN_RE = new RegExp(`\\b(${FORBIDDEN_WORDS.join('|')})\\b`, 'i');
const ALLOWED_HEAD_RE = /^(select|with|show)\b/i;

/**
 * @param {unknown} sql
 * @returns {{ ok: boolean, reasons: string[], statement: string|null }}
 */
export function checkStatement(sql) {
  const reasons = [];
  if (typeof sql !== 'string' || sql.trim().length === 0) {
    return { ok: false, reasons: ['statement is empty or not a string'], statement: null };
  }
  const trimmed = sql.trim();
  const withoutTerminator = trimmed.replace(/;+\s*$/, '');

  if (withoutTerminator.includes(';')) reasons.push('multiple statements are not permitted');
  if (withoutTerminator.includes('--') || withoutTerminator.includes('/*')) {
    reasons.push('SQL comments are not permitted');
  }
  if (!ALLOWED_HEAD_RE.test(withoutTerminator)) {
    reasons.push('only single SELECT / WITH / SHOW statements are permitted');
  }
  if (FORBIDDEN_RE.test(withoutTerminator)) {
    reasons.push('statement contains a keyword that is not permitted in a read-only session');
  }
  return { ok: reasons.length === 0, reasons, statement: reasons.length === 0 ? withoutTerminator : null };
}

/** Throws a plain Error (no driver objects) when the statement is not permitted. */
export function assertStatementAllowed(sql) {
  const result = checkStatement(sql);
  if (!result.ok) {
    const err = new Error('SQL statement rejected by the read-only guard');
    err.code = 'SQL_GUARD_REJECTED';
    err.reasons = result.reasons;
    throw err;
  }
  return result.statement;
}
