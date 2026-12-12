// ============================================================================
// Manifest: scope-bound run records + pre-image policy.
//
// HARD RULES
//   * A manifest is bound to ONE target environment fingerprint and an explicit
//     database + collection scope. Entries that do not match are rejected.
//   * Pre-images are NEVER redacted output. Redaction is for logs only. A
//     lossless pre-image store is REQUIRED for any update to be recoverable; a
//     pre-image is only ever captured through `pre-image-store.mjs`, which
//     writes BSON durably and verifies it by reading it back. Without a
//     configured store, pre-image persistence is DENIED (fail closed).
//   * There is NO rollback execution engine. The pure predicates below only
//     express what a future, clone-scoped engine MUST prove. A full-document
//     hash is NOT compare-and-swap and does not protect against concurrency.
//
// This module performs NO database access.
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { docHash } from './canonical.mjs';

const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Reject path separators, traversal, NULs, control chars and unsafe names. */
export function assertSafeSegment(value, label = 'segment') {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (!SEGMENT_RE.test(value)) {
    throw new Error(`${label} is unsafe: allowed characters are [A-Za-z0-9._-], must start alphanumeric, max 64 chars`);
  }
  if (value.includes('..')) throw new Error(`${label} is unsafe: path traversal rejected`);
  return value;
}

export function newRunId(prefix = 'run', now = new Date()) {
  assertSafeSegment(prefix, 'runId prefix');
  const stamp = now.toISOString().replace(/[:.]/g, '-').replace(/Z$/, '');
  return assertSafeSegment(`${prefix}-${stamp}`, 'runId');
}

export const ALLOWED_ACTIONS = Object.freeze(['insert', 'update', 'skip']);

function entryKey(entry) {
  return [entry.collection, entry.targetId ?? '', entry.sourceId ?? '', entry.action].join('|');
}

function entryProblems(entry, runId, phase, scope) {
  const problems = [];
  if (entry.runId !== runId) problems.push('entry runId does not match the active run');
  if (entry.phase !== phase) problems.push('entry phase does not match the active phase');
  if (entry.environmentFingerprint !== scope.environmentFingerprint) {
    problems.push('entry environment fingerprint does not match the manifest scope');
  }
  if (!ALLOWED_ACTIONS.includes(entry.action)) problems.push('entry action is not permitted');
  if (scope.collections.length > 0 && !scope.collections.includes(entry.collection)) {
    problems.push('entry collection is outside the manifest scope');
  }
  return problems;
}

export class Manifest {
  /**
   * @param {{ dir: string, runId: string, phase: string, scope: object, enable?: boolean }} init
   */
  constructor({ dir, runId, phase, scope, enable = false }) {
    if (!dir) throw new Error('manifest directory is required');
    if (!scope || typeof scope !== 'object') throw new Error('manifest scope is required');
    if (!scope.environmentFingerprint) throw new Error('manifest scope requires environmentFingerprint');
    if (!scope.dbName) throw new Error('manifest scope requires dbName');

    this.dir = path.resolve(String(dir));
    this.runId = assertSafeSegment(runId, 'runId');
    this.phase = assertSafeSegment(phase, 'phase');
    this.enable = Boolean(enable);
    this.scope = Object.freeze({
      environmentFingerprint: String(scope.environmentFingerprint),
      targetIdentity: scope.targetIdentity ? String(scope.targetIdentity) : null,
      dbName: String(scope.dbName),
      collections: Object.freeze([...(scope.collections || [])].map(String).sort()),
      attestationRef: scope.attestationRef ? String(scope.attestationRef) : null,
      createdAt: scope.createdAt ? String(scope.createdAt) : null,
    });

    this.file = path.join(this.dir, `${this.runId}__${this.phase}.jsonl`);
    this.preImageDir = path.join(this.dir, `${this.runId}__${this.phase}.pre`);
    this._assertContained(this.file);
    this._assertContained(this.preImageDir);
    this._seen = new Set();
  }

  _assertContained(target) {
    const resolved = path.resolve(target);
    if (resolved !== this.dir && !resolved.startsWith(this.dir + path.sep)) {
      throw new Error('refusing to use a path outside the configured runs directory');
    }
  }

  /** Record an entry. Throws on scope mismatch or duplicate. Persists only if enabled. */
  record(entry) {
    if (!entry || typeof entry !== 'object') throw new Error('manifest entry must be an object');
    const problems = entryProblems(entry, this.runId, this.phase, this.scope);
    if (problems.length > 0) {
      const err = new Error(`manifest entry rejected: ${problems.join('; ')}`);
      err.code = 'MANIFEST_ENTRY_REJECTED';
      err.problems = problems;
      throw err;
    }
    const key = entryKey(entry);
    if (this._seen.has(key)) {
      const err = new Error('duplicate manifest entry rejected');
      err.code = 'MANIFEST_DUPLICATE';
      throw err;
    }
    this._seen.add(key);
    if (this.enable) {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.appendFileSync(this.file, `${JSON.stringify(entry)}\n`, 'utf8');
    }
    return { recorded: true, persisted: this.enable };
  }

  /**
   * Idempotent parse. A truncated trailing line is reported, not treated as an
   * entry, and earlier valid records are preserved.
   */
  entries() {
    const result = { entries: [], malformed: [], truncated: false, file: this.file, scope: this.scope };
    if (!fs.existsSync(this.file)) return result;
    const raw = fs.readFileSync(this.file, 'utf8');
    const endsWithNewline = raw.endsWith('\n');
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.trim() === '') continue;
      try {
        result.entries.push(JSON.parse(line));
      } catch {
        if (i === lines.length - 1 && !endsWithNewline) result.truncated = true;
        else result.malformed.push({ index: i });
      }
    }
    return result;
  }

  /** Duplicate keys observed in the existing file. */
  duplicates() {
    const seen = new Set();
    const dups = [];
    for (const entry of this.entries().entries) {
      const key = entryKey(entry);
      if (seen.has(key)) dups.push(key);
      else seen.add(key);
    }
    return dups;
  }
}

// ---------------------------------------------------------------------------
// Pre-images: a lossless store is REQUIRED, and is optional to configure.
//
// The previous version always threw, which made updates permanently
// impossible. The behaviour is now: a store is used when one is configured,
// and WITHOUT a store the same fail-closed answer is returned. Redacted
// output is still never acceptable as a pre-image.
// ---------------------------------------------------------------------------

export const PRE_IMAGE_STORAGE = Object.freeze({
  available: false,
  reason:
    'No lossless, access-controlled pre-image store is configured. '
    + 'Redacted output can never restore original values and must never be used as a pre-image.',
});

/**
 * Report the capability of a pre-image store.
 *
 * @param {{capture:Function, read:Function, verify:Function}} [store]
 * @returns {{available:boolean, reason:string|null}}
 */
export function preImageCapability(store = null) {
  if (!store
    || typeof store.capture !== 'function'
    || typeof store.read !== 'function'
    || typeof store.verify !== 'function') {
    return { ...PRE_IMAGE_STORAGE };
  }
  return { available: true, reason: null };
}

export class PreImageBlockedError extends Error {
  constructor(reason) {
    super(`PRE-IMAGE STORAGE BLOCKED: ${reason}`);
    this.name = 'PreImageBlockedError';
    this.code = 'PRE_IMAGE_BLOCKED';
    this.reason = reason;
  }
}

/**
 * Capture a lossless pre-image through a configured store.
 *
 * With no store this THROWS, exactly as before: an update that cannot be made
 * recoverable must not proceed. With a store it delegates to the store, which
 * writes the document durably and verifies it by reading it back.
 */
export function savePreImage(store, { collection, id, doc } = {}) {
  const cap = preImageCapability(store);
  if (!cap.available) throw new PreImageBlockedError(cap.reason);
  return store.capture({ collection, id, doc });
}


// ---------------------------------------------------------------------------
// Rollback preconditions: pure predicates only. NOT an executor.
// ---------------------------------------------------------------------------

export const ROLLBACK_NOT_IMPLEMENTED = Object.freeze({
  implemented: false,
  reason:
    'No rollback execution engine exists and none may be added until a verified '
    + 'disposable clone, lossless pre-images and compare-and-swap semantics are available.',
  requirements: Object.freeze([
    'an insert may only be rolled back after proving the document did not exist before the run',
    'the current full-document hash must equal the recorded post-state hash before deletion',
    'an update may only be rolled back from a complete lossless pre-image plus a compare-and-swap on the recorded post-state',
    'a hash alone is not compare-and-swap and does not protect against concurrent writers',
  ]),
});

/** @returns {{ ok: boolean, reasons: string[] }} */
export function canDeleteInsert({ entry, preExistence, currentDoc, expectedPostHash } = {}) {
  const reasons = [];
  if (!entry || entry.action !== 'insert') reasons.push('entry is not an insert');
  if (!preExistence || preExistence.checked !== true) reasons.push('no pre-existence probe recorded');
  else if (preExistence.existedBefore !== false) reasons.push('document existed before the run');
  if (currentDoc == null) reasons.push('current document not found');
  else if (!expectedPostHash) reasons.push('recorded post-state hash is missing');
  else if (docHash(currentDoc) !== expectedPostHash) reasons.push('current document does not match the recorded post-state');
  return { ok: reasons.length === 0, reasons };
}

/** @returns {{ ok: boolean, reasons: string[] }} */
export function canRestoreUpdate({ entry, preImage, currentDoc, expectedPostHash } = {}) {
  const reasons = [];
  if (!entry || entry.action !== 'update') reasons.push('entry is not an update');
  if (!preImage || preImage.lossless !== true) {
    reasons.push('a lossless pre-image is required (redacted output is never valid)');
  }
  if (currentDoc == null) reasons.push('current document not found');
  else if (!expectedPostHash) reasons.push('recorded post-state hash is missing');
  else if (docHash(currentDoc) !== expectedPostHash) {
    reasons.push('compare-and-swap failed: current state does not match the recorded post-state');
  }
  return { ok: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// Scope construction.
// ---------------------------------------------------------------------------

/** Build a scope bound to a target identity. Never stores credentials or the URI. */
export function manifestScope({ identity, dbName, collections = [], attestationRef = null, createdAt = null }) {
  if (!identity || !identity.hash) throw new Error('manifest scope requires a target identity fingerprint');
  if (!dbName) throw new Error('manifest scope requires a database name');
  return Object.freeze({
    environmentFingerprint: identity.hash,
    targetIdentity: identity.label,
    dbName: String(dbName),
    collections: Object.freeze([...collections].map(String).sort()),
    attestationRef: attestationRef || null,
    createdAt: createdAt || new Date().toISOString(),
  });
}
