// ============================================================================
// lib/generation/idempotency.ts
//
// Request-deduplication for schedule mutations. Scopes an idempotency key to
// (actor, generation, operation) and stores the canonical outcome so that a
// retried request replays the original result instead of re-executing.
//
// Deliberately dependency-injected (no `server-only`, no lib/mongo) so the
// isolated reliability suite can exercise it end to end.
// ============================================================================

import { createHash } from 'node:crypto';
import type { Db } from 'mongodb';

export type IdempotencyOperation = 'MOVE' | 'SWAP' | 'SWAP_CELL' | 'DELETE' | 'CREATE';

export interface IdempotencySeed {
  db: Db;
  actorUserId: string;
  generationId: string;
  operation: IdempotencyOperation;
  /** Opaque client key; null/absent/empty means "new attempt, no dedupe". */
  key?: string | null;
  /** Canonical payload — only semantics-affecting fields, stable key order. */
  payload: Record<string, unknown>;
  /** TTL for the key document; default 7 days. */
  ttlMs?: number;
  /** Bounded wait for an overlapping inflight key to finalize; default 3s. */
  waitMs?: number;
}

export type ReserveOutcome =
  | { kind: 'proceed'; keyDocId: string | null }
  | { kind: 'replay'; value: unknown }
  | { kind: 'key_reused' }
  | { kind: 'inflight' };

export interface FinalizeSeed {
  db: Db;
  actorUserId: string;
  generationId: string;
  operation: IdempotencyOperation;
  key?: string | null;
  ttlMs?: number;
}

export interface FinalizeOutcome {
  outcome: 'completed' | 'failed';
  result: unknown;
  reason?: string | null;
}

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export interface ScheduleMutationKeyDoc {
  _id: string;
  key: string;
  actorUserId: string;
  generationId: string;
  operation: IdempotencyOperation;
  payloadHash: string;
  status: 'inflight' | 'completed' | 'failed';
  result?: unknown;
  reason?: string | null;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
}

const keysCollection = (db: Db) => db.collection<ScheduleMutationKeyDoc>('scheduleMutationKeys');

const hashHex = (s: string): string =>
  createHash('sha256').update(s, 'utf8').digest('hex');

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

export function stableCanonicalPayload(payload: Record<string, unknown>): string {
  const keys = Object.keys(payload).sort();
  const normalized = keys.map((k) => [k, payload[k] === undefined ? null : payload[k]]);
  return JSON.stringify(normalized);
}

export function payloadHashOf(payload: Record<string, unknown>): string {
  return hashHex(stableCanonicalPayload(payload));
}

export function keyDocIdOf(seed: Pick<IdempotencySeed, 'actorUserId' | 'generationId' | 'operation' | 'key'>): string {
  return hashHex(`${seed.actorUserId}|${seed.generationId}|${seed.operation}|${seed.key ?? ''}`);
}

/**
 * Reserve-or-replay. Call BEFORE acquiring the lease/fence.
 *
 * - absent/empty key  -> { kind: 'proceed', keyDocId: null } (fresh attempt, no dedupe)
 * - first caller      -> insert {_id, status:'inflight'} -> { kind: 'proceed', keyDocId }
 * - duplicate same payload + terminal state -> { kind: 'replay', value }
 * - duplicate, same payload, still inflight -> wait up to `waitMs` for the owner to
 *   finalize, then replay its outcome (or report `inflight` if it never finalizes)
 * - duplicate, different payload            -> { kind: 'key_reused' }
 */
export async function reserveMutation(seed: IdempotencySeed): Promise<ReserveOutcome> {
  const key = seed.key?.trim();
  if (!key) return { kind: 'proceed', keyDocId: null };

  const ttl = seed.ttlMs ?? DEFAULT_TTL_MS;
  const waitMs = seed.waitMs ?? 3_000;
  const payloadHash = payloadHashOf(seed.payload);
  const docId = keyDocIdOf({ actorUserId: seed.actorUserId, generationId: seed.generationId, operation: seed.operation, key });
  const now = new Date();

  try {
    await keysCollection(seed.db).insertOne({
      _id: docId,
      key,
      actorUserId: seed.actorUserId,
      generationId: seed.generationId,
      operation: seed.operation,
      payloadHash,
      status: 'inflight',
      createdAt: now,
      updatedAt: now,
      expiresAt: new Date(now.getTime() + ttl),
    });
    return { kind: 'proceed', keyDocId: docId };
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    const existing = await keysCollection(seed.db).findOne({ _id: docId });
    if (!existing) {
      // Defensive: unique index disagrees with the stored row — re-enter as a fresh attempt.
      return { kind: 'proceed', keyDocId: null };
    }
    const same =
      existing.actorUserId === seed.actorUserId &&
      existing.generationId === seed.generationId &&
      existing.operation === seed.operation &&
      existing.payloadHash === payloadHash;
    if (!same) return { kind: 'key_reused' };
    if (existing.status === 'completed' || existing.status === 'failed') {
      return { kind: 'replay', value: existing.result };
    }
    // The owner is mid-mutation; watch for its outcome for a bounded time so the
    // caller replays the original result instead of erroring out.
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await sleep(50);
      const watched = await keysCollection(seed.db).findOne({ _id: docId });
      if (watched && (watched.status === 'completed' || watched.status === 'failed')) {
        return { kind: 'replay', value: watched.result };
      }
      if (watched && watched.actorUserId === seed.actorUserId && watched.payloadHash === payloadHash) {
        continue; // still the same inflight mutation — keep watching
      }
    }
    return { kind: 'inflight' };
  }
}

/** Persist the outcome of a mutation into the key document. Best-effort. */
export async function finalizeMutation(
  seed: FinalizeSeed,
  outcome: FinalizeOutcome,
): Promise<void> {
  const key = seed.key?.trim();
  if (!key) return;
  const docId = keyDocIdOf({ actorUserId: seed.actorUserId, generationId: seed.generationId, operation: seed.operation, key });
  await keysCollection(seed.db).updateOne(
    { _id: docId },
    {
      $set: {
        status: outcome.outcome,
        result: outcome.result,
        reason: outcome.reason ?? null,
        updatedAt: new Date(),
      },
    },
  );
}

/** Ensure the TTL + diagnostics indexes exist. Idempotent, safe to call at boot/test. */
export async function ensureScheduleMutationKeysIndexes(db: Db): Promise<void> {
  await db.collection('scheduleMutationKeys').createIndex(
    { expiresAt: 1 },
    { name: 'ttl_expiresAt', expireAfterSeconds: 0, background: true },
  );
  await db.collection('scheduleMutationKeys').createIndex(
    { actorUserId: 1, generationId: 1, expiresAt: 1 },
    { name: 'by_actor_generation_expiry', background: true },
  );
}

const isDuplicateKeyError = (err: unknown): boolean => {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return code === 11000 || code === '11000';
};
