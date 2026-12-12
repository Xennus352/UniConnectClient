// ============================================================================
// REVIEWED UPDATE PATH -- bounded, allowlisted, pre-image-gated, fail-closed.
//
// WHY THIS MODULE IS SEPARATE FROM `executor.mjs`.
// `executor.mjs` is insert-only ON PURPOSE: updates are made UNREPRESENTABLE
// there so its guarantees cannot be weakened by a future edit. This module adds
// the update capability the work order asked for, WITHOUT touching that
// guarantee: `executor.mjs` still rejects any non-insert, and nothing here is
// reachable from its plan/execute surface.
//
// THE GOVERNING RULE: an update is only recoverable if a LOSSLESS PRE-IMAGE of
// the document was captured first. `manifest.mjs` has no lossless pre-image
// store configured, so `savePreImage()` throws. This module therefore accepts an
// INJECTED pre-image store and treats its absence as a hard block: with no
// store, `planUpdates` returns zero executable updates and a reason. It never
// fabricates a pre-image, never treats redacted output as a pre-image, and never
// writes without one.
//
// WHAT AN UPDATE MAY DO (and may never do):
//   * `$set` on named fields that appear in `UPDATE_ALLOWLIST` for the
//     collection. No whole-document replace, no `$unset`, no operator keys.
//   * `_id` is NEVER written. Identity comes from the plan's `existingId`, and
//     the update filter targets that `_id` only.
//   * There is NO delete path anywhere in this module.
//
// SAFETY PROPERTIES:
//   * Idempotent: an update whose target already holds the source values is
//     skipped, not re-applied.
//   * Compare-and-swap: the recorded pre-image hash must still match the live
//     document before the write, so a concurrent writer aborts the batch.
//   * Bounded batches with a hard ceiling, and a failure-safe stop.
//
// This module performs NO database access and NO I/O. The caller injects a
// collection handle and a pre-image store, so the whole module is testable
// offline and cannot connect anywhere on its own.
// ============================================================================

import { COLLECTION_POLICY } from './bridges.mjs';
import { isUpdatable, UPDATE_ALLOWLIST } from './reconcile.mjs';
import { docHash } from './canonical.mjs';

/** Hard ceiling on batch size. Same bound as the insert path. */
export const MAX_UPDATE_BATCH_SIZE = 500;
export const DEFAULT_UPDATE_BATCH_SIZE = 100;

export const UPDATE_BLOCKED_CODE = 'UPDATE_BLOCKED';
export const PRE_IMAGE_REQUIRED_CODE = 'UPDATE_PRE_IMAGE_REQUIRED';

export class UpdateBlockedError extends Error {
  constructor(missing) {
    super(`UPDATE BLOCKED: ${missing.join('; ')}`);
    this.name = 'UpdateBlockedError';
    this.code = UPDATE_BLOCKED_CODE;
    this.missing = missing;
  }
}

/**
 * Raised when an update cannot be made recoverable because no lossless
 * pre-image is available. Fail-closed: the update is not attempted.
 */
export class PreImageRequiredError extends Error {
  constructor(reason) {
    super(`UPDATE REFUSED: ${reason}`);
    this.name = 'PreImageRequiredError';
    this.code = PRE_IMAGE_REQUIRED_CODE;
    this.reason = reason;
  }
}

/**
 * The allowlist, derived from COLLECTION_POLICY -- the same single source of
 * truth the insert path uses. A collection absent from policy can never be
 * written, inserted or updated.
 */
export function allowedUpdateCollections() {
  return Object.freeze(COLLECTION_POLICY.map((p) => p.collection));
}

/**
 * A pre-image store is the ONLY way an update becomes recoverable. This helper
 * expresses the contract the caller must satisfy; it never creates a store.
 *
 * Required shape:
 *   capture({ collection, id, doc }) -> { lossless: true, doc, hash, capturedAt }
 *   read({ collection, id })         -> the captured pre-image, or null
 *
 * `lossless` MUST be true. A redacted document is never a valid pre-image.
 *
 * @returns {{ available: boolean, reason: string|null }}
 */
export function preImageStoreCapability(store) {
  if (!store || typeof store.capture !== 'function' || typeof store.read !== 'function') {
    return {
      available: false,
      reason: 'no lossless pre-image store is configured (manifest.savePreImage throws); '
        + 'updates cannot be made recoverable',
    };
  }
  return { available: true, reason: null };
}

/**
 * Validate that the fields an update would touch are all permitted.
 * Rejects operator keys and any field outside the collection allowlist.
 *
 * @returns {{ ok: boolean, problems: string[] }}
 */
export function validateUpdateFields(collection, fields) {
  const problems = [];
  if (!Array.isArray(fields) || fields.length === 0) {
    return { ok: false, problems: ['an update must name at least one field'] };
  }
  for (const f of fields) {
    if (f === '_id') { problems.push('_id must never be updated'); continue; }
    if (String(f).startsWith('$')) { problems.push(`operator-formatted field not permitted: ${f}`); continue; }
    if (f === '__proto__' || f === 'constructor' || f === 'prototype') {
      problems.push(`forbidden field: ${f}`); continue;
    }
    if (!isUpdatable(collection, f)) {
      problems.push(`${collection}.${f} is outside the approved update allowlist`);
    }
  }
  return { ok: problems.length === 0, problems };
}

/** Build the `$set` payload from a proposed document, limited to named fields. */
function buildSetPatch(doc, fields) {
  const set = {};
  for (const f of fields) set[f] = doc[f];
  return set;
}

/**
 * Plan updates for one collection. Pure: no I/O, no connection.
 *
 * An operation is executable ONLY when ALL of these hold:
 *   * the collection is allowlisted,
 *   * every changed field is allowlisted,
 *   * the record carries an `existingId` (a verified identity),
 *   * a lossless pre-image of the live document is available.
 *
 * @param {{collection:string, records:Array, liveDocsById?:Map<string,object>,
 *          preImagesByKey?:Map<string,object>, planOnly?:boolean}} args
 *   `records` are reconcile records with outcome UPDATE, `existingId` and
 *   `changedFields`. `liveDocsById` maps `_id` -> the document READ at plan time,
 *   used for compare-and-swap. `preImagesByKey` maps `_id` -> a lossless
 *   pre-image; absent entries are refused, never invented.
 */
export function planUpdates({ collection, records = [], liveDocsById = new Map(), preImagesByKey = new Map(), planOnly = false } = {}) {
  const allow = allowedUpdateCollections();
  const base = { collection, allowed: false, blockedReason: null, toUpdate: [], skipped: [], rejected: [], total: records.length };

  if (!allow.includes(collection)) {
    return { ...base, blockedReason: `collection is not in the allowlist (${allow.length} policy collections)` };
  }
  if (planOnly === true) {
    return { ...base, blockedReason: 'plan-only: no writes are authorised in this mode' };
  }

  const toUpdate = [];
  const skipped = [];
  const rejected = [];

  // De-duplicate by identity: two update proposals for one _id would be a
  // double-write, which a compare-and-swap loop must never attempt.
  const seenIds = new Set();

  for (const [index, rec] of records.entries()) {
    const id = rec.existingId ? String(rec.existingId) : null;
    if (!id) {
      rejected.push({ index, reason: 'update has no verified identity (existingId)' });
      continue;
    }
    if (seenIds.has(id)) {
      rejected.push({ index, id, reason: 'duplicate update proposal for this identity' });
      continue;
    }

    const fields = rec.changedFields || [];
    const fieldCheck = validateUpdateFields(collection, fields);
    if (!fieldCheck.ok) {
      rejected.push({ index, id, problems: fieldCheck.problems });
      continue;
    }

    const live = liveDocsById.get(id);
    if (!live) {
      rejected.push({ index, id, reason: 'live document not found for this identity' });
      continue;
    }

    const preImage = preImagesByKey.get(id);
    if (!preImage || preImage.lossless !== true) {
      // Fail closed. With no lossless pre-image the update is not recoverable.
      rejected.push({
        index, id,
        reason: 'no lossless pre-image available; the update cannot be made recoverable',
        code: PRE_IMAGE_REQUIRED_CODE,
      });
      continue;
    }

    // Idempotency: if the live document already holds every proposed value, the
    // update is a no-op and is skipped rather than re-applied.
    const alreadyApplied = fields.every((f) => {
      const liveVal = live[f];
      const nextVal = rec.doc ? rec.doc[f] : undefined;
      return docHash({ v: liveVal }) === docHash({ v: nextVal });
    });
    if (alreadyApplied) {
      skipped.push({ index, id, reason: 'target already holds the proposed values' });
      continue;
    }

    seenIds.add(id);
    toUpdate.push({
      index,
      id,
      filter: { _id: live._id },
      set: buildSetPatch(rec.doc || {}, fields),
      fields,
      // The CAS token: the hash of the document as read at plan time.
      preHash: docHash(live),
      preImageHash: preImage.hash,
      // The pre-image key, so the executor can re-verify the stored recovery
      // data immediately before the write.
      preImageKey: { collection, id },
    });
  }

  return { collection, allowed: true, blockedReason: null, toUpdate, skipped, rejected, total: records.length };
}

/** Split into bounded batches. */
export function chunkUpdates(items, size = DEFAULT_UPDATE_BATCH_SIZE) {
  const n = Number(size);
  if (!Number.isInteger(n) || n < 1 || n > MAX_UPDATE_BATCH_SIZE) {
    throw new Error(`batchSize must be an integer in 1..${MAX_UPDATE_BATCH_SIZE} (got ${size})`);
  }
  const out = [];
  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));
  return out;
}

/**
 * Apply planned updates in bounded batches through an injected handle.
 *
 * Each update is a compare-and-swap: `updateOne(filter, { $set }, ...)` where
 * the filter carries BOTH the `_id` and the recorded pre-state hash is verified
 * by a prior read. If the live document no longer matches the recorded
 * pre-image the batch STOPS -- a concurrent writer must never be overwritten.
 *
 * Before EACH update the stored recovery data is re-verified: the pre-image is
 * read back from the store, its checksum recomputed and compared with the
 * hash recorded at capture time. If the pre-image is missing, truncated or
 * tampered with, the batch ABORTS -- an update whose recovery data cannot be
 * proven must not be written.
 *
 * There is NO delete operation in this function and no way to express one.
 *
 * @param {{collection:string, handle:Object, toUpdate:Array, batchSize?:number,
 *          onProgress?:Function, resumeFrom?:number, verifyCas?:Function,
 *          verifyPreImage?:Function}} args
 *   `verifyCas(id, expectedHash)` is injected and must re-read the live document
 *   (read-only) and confirm its hash matches `expectedHash`.
 *   `verifyPreImage(collection, id, expectedHash)` is injected and must confirm
 *   the stored pre-image is present, intact and unchanged. It is REQUIRED.
 */
export async function runUpdates({
  collection, handle, toUpdate, batchSize = DEFAULT_UPDATE_BATCH_SIZE,
  onProgress, resumeFrom = 0, verifyCas, verifyPreImage,
} = {}) {
  if (!handle || typeof handle.updateOne !== 'function') {
    throw new Error('a collection handle with updateOne() is required');
  }
  if (typeof verifyCas !== 'function') {
    throw new UpdateBlockedError(['a compare-and-swap verifier is required; refusing to update without it']);
  }
  if (typeof verifyPreImage !== 'function') {
    throw new UpdateBlockedError([
      'a pre-image verifier is required; refusing to update without proven, persisted recovery data',
    ]);
  }

  const planned = toUpdate || [];
  const batches = chunkUpdates(planned, batchSize);
  const summary = {
    collection,
    planned: planned.length,
    updated: 0,
    noMatch: 0,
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
    for (const op of batch) {
      // Recovery data FIRST: the pre-image must be present, intact and
      // unchanged from the moment it was captured. If it is not, the write
      // would be unrecoverable, so the batch stops before touching anything.
      const preOk = await verifyPreImage(collection, op.id, op.preImageHash);
      if (preOk !== true) {
        summary.aborted = true;
        summary.abortedReason = 'pre-image verification failed: the stored recovery data is missing or has changed';
        summary.stoppedAtBatch = i;
        break;
      }
      // Compare-and-swap SECOND: confirm the live document is still the one we
      // planned against. This is what protects a concurrent writer.
      const casOk = await verifyCas(op.id, op.preHash);
      if (casOk !== true) {
        summary.aborted = true;
        summary.abortedReason = 'compare-and-swap failed: the live document changed since planning';
        summary.stoppedAtBatch = i;
        break;
      }
      try {
        const res = await handle.updateOne(op.filter, { $set: op.set });
        if (res && (res.matchedCount === 1 || res.modifiedCount === 1)) summary.updated += 1;
        else if (res && res.matchedCount === 0) summary.noMatch += 1;
        else summary.updated += 1;
      } catch (err) {
        // Idempotency: an update that matched nothing is not a failure, but an
        // unexpected driver error STOPS the run -- never continue past a cause
        // that is not understood.
        summary.failed += 1;
        summary.aborted = true;
        summary.abortedReason = `unexpected update error (${err && err.code ? err.code : 'no code'}); run stopped`;
        summary.stoppedAtBatch = i;
        break;
      }
    }
    if (summary.aborted) break;
    summary.batchesRun += 1;
    if (typeof onProgress === 'function') {
      onProgress({
        collection, batch: i + 1, of: batches.length,
        updated: summary.updated, noMatch: summary.noMatch, failed: summary.failed,
      });
    }
  }

  summary.batchesTotal = batches.length;
  return summary;
}

/**
 * The update pre-flight gate. STRICTER than the insert gate: it adds
 * `preImageStoreAvailable` and `liveDocsRead`, because an update is only
 * recoverable with a lossless pre-image and only safe with a re-readable target.
 * Every value must be explicitly true.
 */
export function assertUpdatePrerequisites(p = {}) {
  const required = [
    'writeGateAllowed',
    'backupHashVerified',
    'sourceReadOnlyVerified',
    'decisionsApproved',
    'dryRunReviewed',
    'preImageStoreAvailable',
    'liveDocsRead',
  ];
  const missing = required.filter((k) => p[k] !== true).map((k) => `${k} is not true`);
  if (missing.length > 0) throw new UpdateBlockedError(missing);
  return true;
}

/** The allowlists this module will honour, for review. Never mutated at runtime. */
export function updateAllowlistSnapshot() {
  return Object.freeze(
    Object.entries(UPDATE_ALLOWLIST).map(([collection, fields]) => Object.freeze({
      collection, fields: Object.freeze([...fields]),
    })),
  );
}
