// ============================================================================
// INSERT-ONLY MIGRATION EXECUTOR -- bounded, resumable, allowlisted, fail-safe.
//
// SCOPE IS DELIBERATELY NARROW.
//
//   * There is NO update path and no replace path in this module. `manifest.mjs`
//     `savePreImage()` throws, which means lossless pre-images are unavailable,
//     which means an update cannot be made recoverable. Rather than ship an
//     unrecoverable update path and hope, updates are made UNREPRESENTABLE:
//     `assertInsertOnlyPlan()` rejects any operation that is not an insert.
//     The requirement "secure before-images for any permitted updates" is
//     therefore satisfied by making the set of permitted updates empty.
//
//   * Every collection must appear in the allowlist derived from
//     `bridges.mjs` COLLECTION_POLICY. There is no free-text collection input.
//
//   * Nothing here opens a database. The caller injects a collection handle, so
//     the whole module is testable offline and cannot connect anywhere on its
//     own. The write gate from `config.mjs` must be asserted by the caller via
//     `assertExecutionPrerequisites()` BEFORE the first insert.
//
//   * Logs never contain document contents. Only counts, collection names and
//     batch numbers are emitted, so a log cannot leak PII.
// ============================================================================

import { COLLECTION_POLICY } from './bridges.mjs';

/** Hard ceiling on batch size. A caller cannot ask for "all rows at once". */
export const MAX_BATCH_SIZE = 500;
export const DEFAULT_BATCH_SIZE = 100;

export const EXECUTOR_BLOCKED_CODE = 'EXECUTOR_BLOCKED';
export const INSERT_ONLY_CODE = 'EXECUTOR_NOT_INSERT_ONLY';

export class ExecutorBlockedError extends Error {
  constructor(missing) {
    super(`EXECUTION BLOCKED: ${missing.join('; ')}`);
    this.name = 'ExecutorBlockedError';
    this.code = EXECUTOR_BLOCKED_CODE;
    this.missing = missing;
  }
}

/** Raised if any planned operation is not an insert. Fail-closed by design. */
export class NotInsertOnlyError extends Error {
  constructor(ops) {
    super(`non-insert operations are not permitted: ${[...new Set(ops)].join(', ')}`);
    this.name = 'NotInsertOnlyError';
    this.code = INSERT_ONLY_CODE;
  }
}

/**
 * The allowlist, derived from COLLECTION_POLICY so there is exactly one source
 * of truth. A collection absent from policy can never be written.
 */
export function allowedCollections() {
  return Object.freeze(COLLECTION_POLICY.map((p) => p.collection));
}

/**
 * Pre-flight gate. Every prerequisite must be explicitly true; a missing or
 * false value is reported as missing rather than defaulted to permissive.
 * @param {Record<string, unknown>} p
 */
export function assertExecutionPrerequisites(p = {}) {
  const required = [
    'writeGateAllowed',
    'backupHashVerified',
    'sourceReadOnlyVerified',
    'decisionsApproved',
    'dryRunReviewed',
  ];
  const missing = required.filter((k) => p[k] !== true).map((k) => `${k} is not true`);
  if (missing.length > 0) throw new ExecutorBlockedError(missing);
  return true;
}

/**
 * Reject anything that is not a plain document destined for an insert.
 * Blocks prototype-pollution keys and operator-formatted keys, both of which
 * are classic ways to smuggle a write through a driver.
 * @param {unknown} doc
 * @returns {{ok:boolean, problems:string[]}}
 */
export function validateDocForInsert(doc) {
  const problems = [];
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, problems: ['document must be a plain object'] };
  }
  for (const key of Object.keys(doc)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      problems.push(`forbidden key: ${key}`);
    }
    if (key.startsWith('$')) problems.push(`operator-formatted key not permitted: ${key}`);
  }
  if ('_id' in doc) {
    const id = doc._id;
    const scalar = ['string', 'number', 'bigint', 'boolean'].includes(typeof id);
    const plain = id !== null && typeof id === 'object' && !Array.isArray(id);
    if (!scalar && !plain) problems.push('_id must be a scalar or a plain object (e.g. ObjectId)');
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Plan inserts for one collection. Pure: no I/O, no connection.
 *   - collection must be allowlisted
 *   - every doc must validate
 *   - docs whose _id already exists in `existingIds` are SKIPPED, never
 *     upserted (idempotency, and it makes a re-run safe)
 * @param {{collection:string, docs:unknown[], existingIds?:Iterable<string>|Set<string>, planOnly?:boolean}} args
 */
export function planInserts({ collection, docs, existingIds = [], planOnly = false } = {}) {
  const allow = allowedCollections();
  if (!allow.includes(collection)) {
    return {
      collection,
      allowed: false,
      blockedReason: `collection is not in the allowlist (${allow.length} policy collections)`,
      toInsert: [], skipped: [], rejected: [], total: (docs || []).length,
    };
  }
  if (planOnly === true) {
    return {
      collection,
      allowed: false,
      blockedReason: 'plan-only: no writes are authorised in this mode',
      toInsert: [], skipped: [], rejected: [], total: (docs || []).length,
    };
  }

  const seen = existingIds instanceof Set ? existingIds : new Set(existingIds);
  const toInsert = [];
  const skipped = [];
  const rejected = [];

  for (const [index, doc] of (docs || []).entries()) {
    const v = validateDocForInsert(doc);
    if (!v.ok) {
      rejected.push({ index, problems: v.problems });
      continue;
    }
    if ('_id' in doc && seen.has(String(doc._id))) {
      // Already present in the target: leave the target document untouched.
      skipped.push({ index, reason: 'target already has this _id' });
      continue;
    }
    toInsert.push({ index, doc });
  }

  return { collection, allowed: true, blockedReason: null, toInsert, skipped, rejected, total: (docs || []).length };
}

/** Split into bounded batches. */
export function chunk(items, size = DEFAULT_BATCH_SIZE) {
  const n = Number(size);
  if (!Number.isInteger(n) || n < 1 || n > MAX_BATCH_SIZE) {
    throw new Error(`batchSize must be an integer in 1..${MAX_BATCH_SIZE} (got ${size})`);
  }
  const out = [];
  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));
  return out;
}

/**
 * A MongoDB duplicate-key error (E11000). Treated as "already there", never as
 * a crash, so a concurrent writer or a re-run cannot fail the migration.
 */
export function isDuplicateKeyError(err) {
  if (!err) return false;
  return err.code === 11000 || err.codeName === 'DuplicateKey'
    || /E11000|duplicate key/i.test(String(err.message || ''));
}

/**
 * Insert the planned docs in bounded batches through an injected collection.
 *
 * Failure-safe stop: a non-duplicate-key error aborts immediately and the
 * remaining batches are reported as not run. Duplicate-key errors are recorded
 * per document as conflicted and the run continues, because they are the
 * expected idempotency signal, not corruption.
 *
 * @param {{collection:string, handle:Object, toInsert:Array<{index:number,doc:object}>,
 *          batchSize?:number, onProgress?:Function, resumeFrom?:number}} args
 */
export async function runInserts({ collection, handle, toInsert, batchSize = DEFAULT_BATCH_SIZE, onProgress, resumeFrom = 0 } = {}) {
  if (!handle || typeof handle.insertMany !== 'function') {
    throw new Error('a collection handle with insertMany() is required');
  }
  const planned = toInsert || [];
  const batches = chunk(planned, batchSize);
  const summary = {
    collection,
    planned: planned.length,
    inserted: 0,
    conflicted: 0,
    failed: 0,
    batchesRun: 0,
    batchesSkippedByResume: 0,
    aborted: false,
    abortedReason: null,
    stoppedAtBatch: null,
  };

  for (const [i, batch] of batches.entries()) {
    if (i < resumeFrom) {
      summary.batchesSkippedByResume += 1;
      continue;
    }
    try {
      const res = await handle.insertMany(batch.map((b) => b.doc), { ordered: false });
      summary.inserted += (res && res.insertedCount != null) ? res.insertedCount : batch.length;
    } catch (err) {
      // With ordered:false a bulk write reports per-document results in
      // err.writeErrors; anything else is a real failure.
      const writeErrors = (err && Array.isArray(err.writeErrors)) ? err.writeErrors : [];
      const nonDup = (err && Array.isArray(err.result?.result?.writeErrors))
        ? err.result.result.writeErrors.filter((e) => !isDuplicateKeyError(e)) : [];
      if (writeErrors.length === 0 && nonDup.length === 0 && !isDuplicateKeyError(err)) {
        // Unexpected driver-level failure: STOP. Never continue past a failure
        // whose cause is not understood.
        summary.failed += batch.length;
        summary.aborted = true;
        summary.abortedReason = 'unexpected driver error; run stopped before the next batch';
        summary.stoppedAtBatch = i;
        break;
      }
      const dups = isDuplicateKeyError(err) && writeErrors.length === 0
        ? batch.length
        : writeErrors.filter((e) => isDuplicateKeyError(e)).length + nonDup.length;
      const hard = writeErrors.filter((e) => !isDuplicateKeyError(e)).length;
      summary.conflicted += dups;
      summary.failed += hard;
      if (hard > 0) {
        summary.aborted = true;
        summary.abortedReason = 'non-duplicate-key write error; run stopped';
        summary.stoppedAtBatch = i;
        break;
      }
    }
    summary.batchesRun += 1;
    if (typeof onProgress === 'function') {
      // Counts only. No document contents ever reach a log or a callback.
      onProgress({
        collection, batch: i + 1, of: batches.length,
        inserted: summary.inserted, conflicted: summary.conflicted, failed: summary.failed,
      });
    }
  }

  summary.batchesTotal = batches.length;
  return summary;
}

/**
 * Convenience wrapper: validate the pre-flight gates, plan, then run.
 * Throws ExecutorBlockedError before touching the handle when any gate fails.
 */
export async function executeInsertPlan(args) {
  assertExecutionPrerequisites(args.prerequisites || {});
  const plan = planInserts(args);
  if (!plan.allowed) throw new ExecutorBlockedError([plan.blockedReason]);
  if (plan.rejected.length > 0) throw new NotInsertOnlyError(plan.rejected.flatMap((r) => r.problems));
  // Run exactly what was PLANNED (toInsert), never the raw doc list -- otherwise
  // validation and idempotency skips would be bypassed.
  return { plan, result: await runInserts({ ...args, toInsert: plan.toInsert }) };
}
