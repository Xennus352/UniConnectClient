// ============================================================================
// Configuration, target identity, clone evidence and the write gate.
//
// FAIL-CLOSED PRINCIPLES
//   * There is NO write executor in this framework. The gate below exists so a
//     future executor cannot open without positive, externally-provisioned
//     clone evidence.
//   * A database-name DENYLIST is not a gate. It is reported only.
//   * Positive identity ALLOWLIST (MIGRATION_ALLOWED_TARGET_IDS) is required.
//   * Clone markers MUST carry a token, and the token MUST match. A marker
//     without a token always fails.
//   * There is NO "allow live name" override. Removed deliberately.
//   * A marker plus environment variables cannot prove a database is
//     disposable; an external attestation reference is required and is
//     recorded but CANNOT be verified statically.
//
// This module never opens a connection and never prints credentials.
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { sha256Prefix } from './redact.mjs';

export const CLONE_MARKER_COLLECTION = '_migration_meta';
export const CLONE_MARKER_ID = 'clone-identity';

/**
 * Names that LOOK like the live app database. Reporting only -- never the sole
 * reason a target is accepted or rejected.
 */
export const LIVE_NAME_HINTS = Object.freeze(['uniconnect', 'uniconnectprod', 'uniconnectproduction', 'production', 'prod']);

function defaultRunsDir() {
  const preferred = process.platform === 'win32' ? 'D:\\OpenCode\\tmp\\opencode' : os.tmpdir();
  const base = fs.existsSync(preferred) ? preferred : os.tmpdir();
  return path.join(base, 'uniconnect-migration-runs');
}

export function loadConfig(env = process.env) {
  const config = {
    sourceUri: env.NEON_DATABASE_URL || env.SOURCE_DATABASE_URL || '',
    targetUri: env.MONGODB_URI || '',
    // No silent default: an unset database name is a configuration problem,
    // not an implicit "uniconnect".
    targetDbName: env.MONGODB_DB || '',
    sourceAccessRequested: env.MIGRATION_SOURCE_ACCESS === 'enabled',
    sourceRoleVerified: env.MIGRATION_SOURCE_READONLY_ROLE === 'verified',
    writesRequested: env.MIGRATION_ALLOW_WRITES === '1',
    cloneToken: env.MIGRATION_CLONE_TOKEN || '',
    cloneAttestationRef: env.MIGRATION_CLONE_ATTESTATION || '',
    // Operator ASSERTIONS. Each is a claim about work that has happened
    // outside this framework, so each defaults to FALSE and must be set
    // deliberately. The executors require all of them to be exactly true.
    backupHashVerified: env.MIGRATION_BACKUP_HASH_VERIFIED === 'verified',
    decisionsApproved: env.MIGRATION_DECISIONS_APPROVED === 'approved',
    dryRunReviewed: env.MIGRATION_DRY_RUN_REVIEWED === 'reviewed',
    allowedTargetIds: (env.MIGRATION_ALLOWED_TARGET_IDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    runsDir: env.MIGRATION_RUNS_DIR || defaultRunsDir(),
    problems: [],
  };
  if (!config.sourceUri) config.problems.push('source connection string is not set (NEON_DATABASE_URL)');
  if (!config.targetUri) config.problems.push('target connection string is not set (MONGODB_URI)');
  if (!config.targetDbName) config.problems.push('target database name is not set (MONGODB_DB)');
  return config;
}

/**
 * Parse a MongoDB URI into credential-free structural parts.
 * Never returns the userinfo segment.
 * @returns {{valid:boolean, scheme:string, srv:boolean, hosts:{host:string,port:number|null}[], dbPath:string, hasCredentials:boolean}}
 */
export function parseTargetUri(uri) {
  const res = { valid: false, scheme: '', srv: false, hosts: [], dbPath: '', hasCredentials: false };
  if (typeof uri !== 'string' || uri.length === 0) return res;
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(uri);
  if (!m) return res;
  res.scheme = m[1].toLowerCase();
  res.srv = res.scheme.endsWith('+srv');

  let rest = uri.slice(m[0].length);
  const cutCandidates = [rest.indexOf('/'), rest.indexOf('?')].filter((i) => i >= 0);
  const cut = cutCandidates.length ? Math.min(...cutCandidates) : -1;
  let authority = cut >= 0 ? rest.slice(0, cut) : rest;
  const tail = cut >= 0 ? rest.slice(cut) : '';

  const at = authority.lastIndexOf('@');
  if (at >= 0) {
    res.hasCredentials = true;
    authority = authority.slice(at + 1);
  }

  res.hosts = authority
    .split(',')
    .map((h) => {
      const raw = h.trim();
      if (!raw) return null;
      const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(raw);
      if (v6) return { host: v6[1].toLowerCase(), port: v6[2] ? Number(v6[2]) : null };
      const colon = raw.lastIndexOf(':');
      if (colon > -1 && /^\d+$/.test(raw.slice(colon + 1))) {
        return { host: raw.slice(0, colon).toLowerCase(), port: Number(raw.slice(colon + 1)) };
      }
      return { host: raw.toLowerCase(), port: null };
    })
    .filter(Boolean);

  const dbMatch = /^\/([^?]*)/.exec(tail);
  res.dbPath = dbMatch && dbMatch[1] ? decodeURIComponent(dbMatch[1]) : '';
  res.valid = res.hosts.length > 0;
  return res;
}

/**
 * Static target identity. Includes scheme, SRV flag, hosts+ports, the URI
 * database path and the configured database name. Contains no credentials.
 */
export function targetIdentity(config) {
  const parsed = parseTargetUri(config.targetUri);
  const configuredDb = config.targetDbName || '';
  const uriDb = parsed.dbPath || '';
  const hosts = parsed.hosts.map((h) => (h.port ? `${h.host}:${h.port}` : h.host)).sort();

  const normalized = [
    `scheme=${parsed.scheme || 'none'}`,
    `srv=${parsed.srv ? 'yes' : 'no'}`,
    `hosts=${hosts.join(',') || 'none'}`,
    `uriDb=${uriDb || 'none'}`,
    `db=${configuredDb || 'none'}`,
  ].join('|');

  return {
    valid: Boolean(parsed.valid && configuredDb),
    normalized,
    label: `${parsed.scheme || 'none'}://${hosts.join(',') || 'none'}/${configuredDb || 'none'}${parsed.srv ? ' (srv)' : ''}`,
    // Correlation fingerprint of the identity only (never of the URI/credentials).
    hash: sha256Prefix(normalized, 8),
    scheme: parsed.scheme,
    srv: parsed.srv,
    hosts,
    uriDb,
    configuredDb,
    hasCredentials: parsed.hasCredentials,
    dbPathMismatch: Boolean(uriDb && configuredDb && uriDb !== configuredDb),
  };
}

/** Reporting-only heuristic. Never used as the sole gate. */
export function looksLikeLiveDbName(dbName) {
  return LIVE_NAME_HINTS.includes(String(dbName || '').trim().toLowerCase());
}

function constantTimeEqual(a, b) {
  const da = createHash('sha256').update(String(a)).digest();
  const db = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(da, db);
}

/**
 * Read the clone marker from a READ-ONLY target handle and evaluate it.
 * Token verification is mandatory: a marker without a token always fails.
 * @param {{ readCloneMarker: Function }} target
 */
export async function inspectCloneMarker(target, { cloneToken = '', identity } = {}) {
  const fail = (reason) => ({ verified: false, reason, markedAt: null });
  try {
    const doc = await target.readCloneMarker();
    if (!doc) return fail('no clone marker document found');
    if (doc.clone !== true) return fail('marker is not flagged clone:true');
    if (typeof doc.token !== 'string' || doc.token.length === 0) {
      return fail('marker carries no token; token verification is mandatory');
    }
    if (!cloneToken) return fail('MIGRATION_CLONE_TOKEN is not set');
    if (!constantTimeEqual(doc.token, cloneToken)) return fail('marker token does not match MIGRATION_CLONE_TOKEN');
    if (typeof doc.identity !== 'string' || doc.identity.length === 0) {
      return fail('marker has no identity binding');
    }
    if (!identity || !identity.normalized) return fail('configured target identity could not be computed');
    if (!constantTimeEqual(doc.identity, identity.normalized)) {
      return fail('marker identity does not match the configured target identity');
    }
    return { verified: true, reason: 'marker present with token and identity binding', markedAt: doc.markedAt ?? null };
  } catch {
    return fail('clone marker unreadable');
  }
}

/**
 * Full write gate. Requires read-only target handle derived values plus the
 * config. Returns { allowed, blockers } and never throws.
 */
export function evaluateWriteGate(config, marker, identity) {
  const blockers = [];
  if (!config.writesRequested) blockers.push('MIGRATION_ALLOW_WRITES is not 1');
  if (!identity || !identity.valid) blockers.push('target identity is not resolvable (host and MONGODB_DB are required)');
  if (!config.cloneToken) blockers.push('MIGRATION_CLONE_TOKEN is not set');
  if (!config.cloneAttestationRef) {
    blockers.push('MIGRATION_CLONE_ATTESTATION is not set (externally provisioned clone attestation is required)');
  }
  if (!Array.isArray(config.allowedTargetIds) || config.allowedTargetIds.length === 0) {
    blockers.push('MIGRATION_ALLOWED_TARGET_IDS is empty (positive allowlist is required)');
  } else if (identity && identity.valid) {
    const accepted = config.allowedTargetIds.some(
      (id) => id === identity.normalized || id === identity.label || id === `hash:${identity.hash}`,
    );
    if (!accepted) blockers.push('target identity is not present in MIGRATION_ALLOWED_TARGET_IDS');
  }
  // Operator assertions. These are attestations the framework cannot verify
  // itself, so it requires them to be recorded explicitly; defaulting to false
  // means an unset environment can never open the gate.
  if (config.backupHashVerified !== true) blockers.push('MIGRATION_BACKUP_HASH_VERIFIED is not verified');
  if (config.decisionsApproved !== true) blockers.push('MIGRATION_DECISIONS_APPROVED is not approved');
  if (config.dryRunReviewed !== true) blockers.push('MIGRATION_DRY_RUN_REVIEWED is not reviewed');
  if (identity && identity.configuredDb && looksLikeLiveDbName(identity.configuredDb)) {
    blockers.push('target database name looks like the live/dev database (reported as an extra blocker)');
  }
  if (identity && identity.dbPathMismatch) {
    blockers.push('URI database path and MONGODB_DB disagree');
  }
  if (!marker || !marker.verified) blockers.push(`clone marker not verified (${marker ? marker.reason : 'not checked'})`);
  return { allowed: blockers.length === 0, blockers };
}

export class WriteBlockedError extends Error {
  constructor(blockers) {
    super(`WRITE BLOCKED: ${blockers.join('; ')}`);
    this.name = 'WriteBlockedError';
    this.code = 'WRITE_BLOCKED';
    this.blockers = blockers;
  }
}

/**
 * Database names that are NEVER writable, under ANY environment configuration.
 *
 * The live application database is the one place a migration must never touch.
 * The write gate already reports a live-looking name as an extra blocker, but a
 * blocker is only one condition among many -- if every other condition were
 * satisfied, the gate would open. This list makes the refusal UNCONDITIONAL:
 * no combination of `MIGRATION_ALLOW_WRITES`, a clone token, an attestation or
 * an allowlist entry can make these databases writable.
 */
export const NEVER_WRITABLE_DB_NAMES = Object.freeze(['uniconnect']);

/**
 * Refuse to write to the live application database. Fail-closed and absolute.
 *
 * @param {{configuredDb?:string}} identity
 * @returns {true}
 * @throws {WriteBlockedError}
 */
export function assertNotLiveTarget(identity) {
  const db = String((identity && identity.configuredDb) || '').trim().toLowerCase();
  if (!db) {
    throw new WriteBlockedError([
      'target database name is not set; a writable target must name a disposable clone explicitly',
    ]);
  }
  if (NEVER_WRITABLE_DB_NAMES.includes(db) || looksLikeLiveDbName(db)) {
    throw new WriteBlockedError([
      `target database "${db}" is the LIVE application database and is NEVER writable by the migration, `
      + 'regardless of MIGRATION_ALLOW_WRITES, a clone token, a clone attestation or an allowlist entry',
    ]);
  }
  return true;
}

/**
 * Design-level assertion only. No execution path in this framework calls it,
 * because no write executor exists; it exists so a future executor must fail
 * closed. It never returns true in the current environment.
 */
export function assertWritesAllowed(config, marker, identity) {
  const gate = evaluateWriteGate(config, marker, identity);
  if (!gate.allowed) throw new WriteBlockedError(gate.blockers);
}

/**
 * Static capability summary. Nothing here can be verified against a live
 * system, because no connection is permitted.
 */
export function capabilities(config) {
  const identity = targetIdentity(config);
  return {
    sourceRead: {
      requested: config.sourceAccessRequested,
      available: false,
      blockers: [
        'source access is disabled by default',
        'MIGRATION_SOURCE_ACCESS must be "enabled"',
        'a read-only database role must be provisioned externally (MIGRATION_SOURCE_READONLY_ROLE=verified)',
        'role read-only status CANNOT be verified statically',
      ],
    },
    targetRead: {
      requested: Boolean(config.targetUri),
      available: Boolean(config.targetUri && config.targetDbName),
      blockers: config.targetUri && config.targetDbName ? [] : ['MONGODB_URI and MONGODB_DB are required'],
    },
    targetWrite: {
      available: false,
      blockers: [
        'no write executor exists in this framework by design',
        'no disposable clone has been verified in this environment',
        'external clone attestation cannot be verified statically',
      ],
    },
    cloneVerified: false,
    identity,
  };
}
