// ============================================================================
// lib/generation/novelty-reservation.ts
//
// PHASE 29 — Concurrency-safe novelty reservation & commit mechanism for
// standalone MongoDB (no replica-set transactions required).
//
// Why a unique index on exact structuralIdentity alone is insufficient:
//   Two concurrent workers can generate two *different* structural identities
//   that are only 5% apart (< 20% minimum structural distance). A unique index
//   would allow both to commit!
//
// Solution (standalone-MongoDB-safe):
//   1. Per-scope single-document atomic mutex (`noveltyScopeLocks`, keyed by
//      `_id = scopeKey = "${configFingerprint}|${inputFingerprint}"`) with
//      bounded lease TTL and expired-lock recovery.
//   2. Inside the serialized critical section:
//      • Load ALL unexpired `RESERVED` and `COMMITTED` records in
//        `noveltyReservations` for `scopeKey`.
//      • Merge with committed history snapshot and run the full fail-closed
//        8-step `evaluateNoveltyGate` (enforcing BOTH exact structural
//        uniqueness AND >= 20% minimum structural distance against every
//        committed and concurrently reserved candidate).
//      • Atomically insert a `RESERVED` record carrying the structural
//        identity and minimal structural rows snapshot for concurrent distance
//        checks.
//      • Release `noveltyScopeLocks` in `finally`.
//   3. At commit time (`commitReservation`), verify reservation ownership and
//      unexpired lease before flipping `RESERVED -> COMMITTED`.
//   4. On failure/abandon/crash: `releaseReservation` transitions
//      `RESERVED -> RELEASED` and `recoverExpiredReservations` expires stale
//      leases (`RESERVED -> EXPIRED`).
// ============================================================================

import { randomUUID } from 'node:crypto';
import type { Collection, Db, Document } from 'mongodb';
import type { ComparablePlacement } from './diversity.ts';
import type { ScheduleIntegrityResult } from './schedule-integrity.ts';
import { buildScopeKey } from './fingerprints.ts';
import {
  evaluateNoveltyGate,
  PRODUCTION_NOVELTY_THRESHOLD_PERCENT,
  type ComparableHistorySnapshot,
  type NoveltyGateResult,
} from './novelty-gate.ts';

export const NOVELTY_SCOPE_LOCKS_COLLECTION = 'noveltyScopeLocks';
export const NOVELTY_RESERVATIONS_COLLECTION = 'noveltyReservations';

export type ReservationStatus = 'RESERVED' | 'COMMITTED' | 'RELEASED' | 'EXPIRED';

export interface NoveltyScopeLockDoc {
  _id: string; // scopeKey
  lockOwner: string | null;
  lockAcquiredAt: Date | null;
  lockExpiresAt: Date | null;
}

export interface NoveltyReservationDoc {
  _id: string;
  scopeKey: string;
  configFingerprint: string;
  inputFingerprint: string;
  generationId: string;
  attemptId: string;
  structuralIdentity: string;
  status: ReservationStatus;
  rows: ComparablePlacement[];
  createdAt: Date;
  leaseExpiresAt: Date | null;
  committedAt?: Date | null;
  releasedAt?: Date | null;
  releaseReason?: string | null;
}

export interface ReserveParams {
  configFingerprint: string;
  inputFingerprint: string;
  generationId: string;
  attemptId: string;
  candidateRows: ComparablePlacement[];
  integrityResult: ScheduleIntegrityResult;
  committedHistory: ComparableHistorySnapshot;
  thresholdPercent?: number;
  leaseMs?: number;
  lockTtlMs?: number;
  lockWaitMs?: number;
}

export type ReserveResult =
  | {
      ok: true;
      reservationId: string;
      scopeKey: string;
      structuralIdentity: string;
      gateResult: NoveltyGateResult;
      waitMs: number;
    }
  | {
      ok: false;
      reason: 'reservation_conflict' | 'gate_rejected';
      gateResult?: NoveltyGateResult;
      message: string;
      waitMs: number;
    };

export interface NoveltyReservationPort {
  acquireAndReserve(params: ReserveParams): Promise<ReserveResult>;
  commitReservation(params: {
    reservationId: string;
    generationId: string;
    attemptId: string;
  }): Promise<{ ok: true } | { ok: false; reason: 'reservation_conflict' | 'not_found' }>;
  releaseReservation(params: {
    reservationId: string;
    generationId: string;
    attemptId: string;
    reason: string;
  }): Promise<boolean>;
  /**
   * PHASE 32 (P31-B3) — Ownership-fenced, idempotent release of a COMMITTED
   * reservation ONLY when `completeGeneration` definitively fails after
   * commitReservation (e.g. promotion fence `integrity_failed`) and staged rows
   * are discarded. Never releases another generation's or attempt's reservation.
   */
  releaseCommittedReservation?(params: {
    reservationId: string;
    generationId: string;
    attemptId: string;
    reason: string;
  }): Promise<boolean>;
  recoverExpiredReservations(before: Date): Promise<number>;
}

const DEFAULT_RESERVATION_LEASE_MS = 120_000;
const DEFAULT_SCOPE_LOCK_TTL_MS = 10_000;
const DEFAULT_SCOPE_LOCK_WAIT_MS = 5_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mergeHistoryWithReservations(
  base: ComparableHistorySnapshot,
  activeReservations: NoveltyReservationDoc[],
  excludeGenerationId: string,
): ComparableHistorySnapshot {
  const entries = [...base.entries];
  const identitySet = new Set(base.identitySet);

  for (const r of activeReservations) {
    if (r.generationId === excludeGenerationId) continue;
    if (identitySet.has(r.structuralIdentity)) continue;
    identitySet.add(r.structuralIdentity);
    entries.push({
      generationId: r.generationId,
      status: r.status === 'COMMITTED' ? 'COMPLETED' : 'RESERVED',
      finishedAt: (r.committedAt ?? r.createdAt).toISOString(),
      rows: r.rows,
      identity: r.structuralIdentity,
      identity16: r.structuralIdentity.slice(0, 16),
      rowCount: r.rows.length,
      source: 'fingerprinted',
    });
  }

  return {
    ...base,
    entryCount: entries.length,
    entries,
    identitySet,
  };
}

// ---------------------------------------------------------------------------
// Production Standalone-MongoDB Implementation
// ---------------------------------------------------------------------------

type LockRecord = NoveltyScopeLockDoc & Document;
type ReservationRecord = NoveltyReservationDoc & Document;

export class MongoNoveltyReservationStore implements NoveltyReservationPort {
  private readonly locks: Collection<LockRecord>;
  private readonly reservations: Collection<ReservationRecord>;

  constructor(db: Db) {
    this.locks = db.collection<LockRecord>(NOVELTY_SCOPE_LOCKS_COLLECTION);
    this.reservations = db.collection<ReservationRecord>(NOVELTY_RESERVATIONS_COLLECTION);
  }

  private async acquireScopeLock(
    scopeKey: string,
    owner: string,
    ttlMs: number,
    maxWaitMs: number,
  ): Promise<{ acquired: boolean; waitMs: number }> {
    const start = Date.now();
    let backoff = 10;

    while (true) {
      const now = new Date();
      const expiresAt = new Date(now.getTime() + ttlMs);

      // Try atomic steal/claim on existing doc whose lock is free or expired
      const updated = await this.locks.updateOne(
        {
          _id: scopeKey,
          $or: [
            { lockOwner: null },
            { lockExpiresAt: null },
            { lockExpiresAt: { $lte: now } },
          ],
        },
        {
          $set: {
            lockOwner: owner,
            lockAcquiredAt: now,
            lockExpiresAt: expiresAt,
          },
        },
      );
      if (updated.matchedCount === 1) {
        return { acquired: true, waitMs: Date.now() - start };
      }

      // If doc does not exist yet, try atomic insert (E11000 if another worker won)
      try {
        await this.locks.insertOne({
          _id: scopeKey,
          lockOwner: owner,
          lockAcquiredAt: now,
          lockExpiresAt: expiresAt,
        } as LockRecord);
        return { acquired: true, waitMs: Date.now() - start };
      } catch (err: unknown) {
        const code = (err as { code?: number })?.code;
        if (code !== 11000) throw err;
      }

      if (Date.now() - start >= maxWaitMs) {
        return { acquired: false, waitMs: Date.now() - start };
      }
      await sleep(backoff);
      backoff = Math.min(100, backoff * 2);
    }
  }

  private async releaseScopeLock(scopeKey: string, owner: string): Promise<void> {
    await this.locks.updateOne(
      { _id: scopeKey, lockOwner: owner },
      { $set: { lockOwner: null, lockExpiresAt: null } },
    );
  }

  async acquireAndReserve(params: ReserveParams): Promise<ReserveResult> {
    const scopeKey = buildScopeKey(params.configFingerprint, params.inputFingerprint);
    const lockOwner = `${params.generationId}:${params.attemptId}:${randomUUID()}`;
    const lockTtlMs = params.lockTtlMs ?? DEFAULT_SCOPE_LOCK_TTL_MS;
    const lockWaitMs = params.lockWaitMs ?? DEFAULT_SCOPE_LOCK_WAIT_MS;
    const leaseMs = params.leaseMs ?? DEFAULT_RESERVATION_LEASE_MS;
    const threshold = params.thresholdPercent ?? PRODUCTION_NOVELTY_THRESHOLD_PERCENT;

    const lock = await this.acquireScopeLock(scopeKey, lockOwner, lockTtlMs, lockWaitMs);
    if (!lock.acquired) {
      return {
        ok: false,
        reason: 'reservation_conflict',
        message: `Timed out waiting ${lock.waitMs}ms for scope novelty lock`,
        waitMs: lock.waitMs,
      };
    }

    try {
      const now = new Date();
      // Expire any stale reservations in this scope first
      await this.reservations.updateMany(
        { scopeKey, status: 'RESERVED', leaseExpiresAt: { $lte: now } },
        { $set: { status: 'EXPIRED', releasedAt: now, releaseReason: 'lease_expired' } },
      );

      // Load all active (RESERVED unexpired + COMMITTED) reservations for this scope
      const active = (await this.reservations
        .find({
          scopeKey,
          $or: [
            { status: 'COMMITTED' },
            { status: 'RESERVED', leaseExpiresAt: { $gt: now } },
          ],
        })
        .toArray()) as NoveltyReservationDoc[];

      const mergedHistory = mergeHistoryWithReservations(
        params.committedHistory,
        active,
        params.generationId,
      );

      const gateResult = evaluateNoveltyGate(
        {
          rows: params.candidateRows,
          configFingerprint: params.configFingerprint,
          inputFingerprint: params.inputFingerprint,
        },
        mergedHistory,
        {
          thresholdPercent: threshold,
          integrityResult: params.integrityResult,
          requireIntegrity: true,
          requireFingerprints: true,
        },
      );

      if (!gateResult.acceptable || !gateResult.identity) {
        return {
          ok: false,
          reason: 'gate_rejected',
          gateResult,
          message: gateResult.issues[0]?.message ?? `Novelty gate rejected: ${gateResult.reason}`,
          waitMs: lock.waitMs,
        };
      }

      // Supersede any prior active reservations belonging to THIS SAME
      // generationId from earlier attempts (e.g. in-place regeneration of a
      // COMPLETED/PUBLISHED draft). Cross-generation reservations are never
      // touched here — they remain enforced by evaluateNoveltyGate and the
      // unique partial index.
      await this.reservations.updateMany(
        {
          generationId: params.generationId,
          attemptId: { $ne: params.attemptId },
          status: { $in: ['RESERVED', 'COMMITTED'] },
        },
        {
          $set: {
            status: 'RELEASED',
            releasedAt: now,
            releaseReason: 'superseded_by_regeneration',
            leaseExpiresAt: null,
          },
        },
      );

      const reservationId = `nres-${randomUUID()}`;
      const doc: NoveltyReservationDoc = {
        _id: reservationId,
        scopeKey,
        configFingerprint: params.configFingerprint,
        inputFingerprint: params.inputFingerprint,
        generationId: params.generationId,
        attemptId: params.attemptId,
        structuralIdentity: gateResult.identity,
        status: 'RESERVED',
        rows: params.candidateRows,
        createdAt: now,
        leaseExpiresAt: new Date(now.getTime() + leaseMs),
      };

      try {
        await this.reservations.insertOne(doc as ReservationRecord);
      } catch (err: unknown) {
        const code = (err as { code?: number })?.code;
        if (code === 11000) {
          return {
            ok: false,
            reason: 'reservation_conflict',
            gateResult,
            message: 'Unique index rejected duplicate active reservation',
            waitMs: lock.waitMs,
          };
        }
        throw err;
      }

      return {
        ok: true,
        reservationId,
        scopeKey,
        structuralIdentity: gateResult.identity,
        gateResult,
        waitMs: lock.waitMs,
      };
    } finally {
      await this.releaseScopeLock(scopeKey, lockOwner).catch(() => undefined);
    }
  }

  async commitReservation(params: {
    reservationId: string;
    generationId: string;
    attemptId: string;
  }): Promise<{ ok: true } | { ok: false; reason: 'reservation_conflict' | 'not_found' }> {
    const now = new Date();
    const res = await this.reservations.updateOne(
      {
        _id: params.reservationId,
        generationId: params.generationId,
        attemptId: params.attemptId,
        status: 'RESERVED',
        leaseExpiresAt: { $gt: now },
      },
      {
        $set: {
          status: 'COMMITTED',
          committedAt: now,
          leaseExpiresAt: null,
        },
      },
    );
    if (res.matchedCount === 1) return { ok: true };

    const existing = await this.reservations.findOne({ _id: params.reservationId });
    if (!existing) return { ok: false, reason: 'not_found' };
    if (
      existing.status === 'COMMITTED' &&
      existing.generationId === params.generationId &&
      existing.attemptId === params.attemptId
    ) {
      return { ok: true };
    }
    return { ok: false, reason: 'reservation_conflict' };
  }

  async releaseReservation(params: {
    reservationId: string;
    generationId: string;
    attemptId: string;
    reason: string;
  }): Promise<boolean> {
    const res = await this.reservations.updateOne(
      {
        _id: params.reservationId,
        generationId: params.generationId,
        attemptId: params.attemptId,
        status: 'RESERVED',
      },
      {
        $set: {
          status: 'RELEASED',
          releasedAt: new Date(),
          releaseReason: params.reason,
          leaseExpiresAt: null,
        },
      },
    );
    return res.matchedCount === 1;
  }

  async releaseCommittedReservation(params: {
    reservationId: string;
    generationId: string;
    attemptId: string;
    reason: string;
  }): Promise<boolean> {
    const res = await this.reservations.updateOne(
      {
        _id: params.reservationId,
        generationId: params.generationId,
        attemptId: params.attemptId,
        status: 'COMMITTED',
      },
      {
        $set: {
          status: 'RELEASED',
          releasedAt: new Date(),
          releaseReason: params.reason,
          leaseExpiresAt: null,
        },
      },
    );
    return res.matchedCount === 1;
  }

  async recoverExpiredReservations(before: Date): Promise<number> {
    const res = await this.reservations.updateMany(
      { status: 'RESERVED', leaseExpiresAt: { $lte: before } },
      { $set: { status: 'EXPIRED', releasedAt: before, releaseReason: 'lease_expired' } },
    );
    return res.modifiedCount;
  }
}

// ---------------------------------------------------------------------------
// In-Memory Atomic Reference Implementation (mirrors Mongo store semantics
// 1-to-1 for fast isolated concurrency & unit tests)
// ---------------------------------------------------------------------------

export class InMemoryNoveltyReservationStore implements NoveltyReservationPort {
  private readonly locks = new Map<string, NoveltyScopeLockDoc>();
  private readonly reservations = new Map<string, NoveltyReservationDoc>();

  async acquireAndReserve(params: ReserveParams): Promise<ReserveResult> {
    const scopeKey = buildScopeKey(params.configFingerprint, params.inputFingerprint);
    const lockOwner = `${params.generationId}:${params.attemptId}:${randomUUID()}`;
    const lockTtlMs = params.lockTtlMs ?? DEFAULT_SCOPE_LOCK_TTL_MS;
    const lockWaitMs = params.lockWaitMs ?? DEFAULT_SCOPE_LOCK_WAIT_MS;
    const leaseMs = params.leaseMs ?? DEFAULT_RESERVATION_LEASE_MS;
    const threshold = params.thresholdPercent ?? PRODUCTION_NOVELTY_THRESHOLD_PERCENT;

    const start = Date.now();
    let acquired = false;
    while (true) {
      const now = new Date();
      const existing = this.locks.get(scopeKey);
      if (
        !existing ||
        existing.lockOwner === null ||
        existing.lockExpiresAt === null ||
        existing.lockExpiresAt.getTime() <= now.getTime()
      ) {
        this.locks.set(scopeKey, {
          _id: scopeKey,
          lockOwner,
          lockAcquiredAt: now,
          lockExpiresAt: new Date(now.getTime() + lockTtlMs),
        });
        acquired = true;
        break;
      }
      if (Date.now() - start >= lockWaitMs) break;
      await sleep(2);
    }

    const waitMs = Date.now() - start;
    if (!acquired) {
      return {
        ok: false,
        reason: 'reservation_conflict',
        message: `Timed out waiting ${waitMs}ms for scope novelty lock`,
        waitMs,
      };
    }

    try {
      // Yield microtask to exercise real async interleaving under Promise.all
      await Promise.resolve();
      const now = new Date();
      for (const r of this.reservations.values()) {
        if (
          r.scopeKey === scopeKey &&
          r.status === 'RESERVED' &&
          r.leaseExpiresAt &&
          r.leaseExpiresAt.getTime() <= now.getTime()
        ) {
          r.status = 'EXPIRED';
          r.releasedAt = now;
          r.releaseReason = 'lease_expired';
        }
      }

      const active = [...this.reservations.values()].filter(
        (r) =>
          r.scopeKey === scopeKey &&
          (r.status === 'COMMITTED' ||
            (r.status === 'RESERVED' &&
              r.leaseExpiresAt !== null &&
              r.leaseExpiresAt.getTime() > now.getTime())),
      );

      const merged = mergeHistoryWithReservations(
        params.committedHistory,
        active,
        params.generationId,
      );

      const gateResult = evaluateNoveltyGate(
        {
          rows: params.candidateRows,
          configFingerprint: params.configFingerprint,
          inputFingerprint: params.inputFingerprint,
        },
        merged,
        {
          thresholdPercent: threshold,
          integrityResult: params.integrityResult,
          requireIntegrity: true,
          requireFingerprints: true,
        },
      );

      if (!gateResult.acceptable || !gateResult.identity) {
        return {
          ok: false,
          reason: 'gate_rejected',
          gateResult,
          message: gateResult.issues[0]?.message ?? `Novelty gate rejected: ${gateResult.reason}`,
          waitMs,
        };
      }

      // Supersede any prior active reservations belonging to THIS SAME
      // generationId from earlier attempts (mirrors Mongo store 1-to-1).
      for (const r of this.reservations.values()) {
        if (
          r.generationId === params.generationId &&
          r.attemptId !== params.attemptId &&
          (r.status === 'RESERVED' || r.status === 'COMMITTED')
        ) {
          r.status = 'RELEASED';
          r.releasedAt = now;
          r.releaseReason = 'superseded_by_regeneration';
          r.leaseExpiresAt = null;
        }
      }

      // Secondary uniqueness check (mirrors unique partial index)
      for (const r of active) {
        if (r.status !== 'RESERVED' && r.status !== 'COMMITTED') continue;
        if (r.structuralIdentity === gateResult.identity) {
          return {
            ok: false,
            reason: 'reservation_conflict',
            gateResult,
            message: 'Duplicate active structural identity',
            waitMs,
          };
        }
      }

      const reservationId = `nres-${randomUUID()}`;
      this.reservations.set(reservationId, {
        _id: reservationId,
        scopeKey,
        configFingerprint: params.configFingerprint,
        inputFingerprint: params.inputFingerprint,
        generationId: params.generationId,
        attemptId: params.attemptId,
        structuralIdentity: gateResult.identity,
        status: 'RESERVED',
        rows: params.candidateRows,
        createdAt: now,
        leaseExpiresAt: new Date(now.getTime() + leaseMs),
      });

      return {
        ok: true,
        reservationId,
        scopeKey,
        structuralIdentity: gateResult.identity,
        gateResult,
        waitMs,
      };
    } finally {
      const cur = this.locks.get(scopeKey);
      if (cur && cur.lockOwner === lockOwner) {
        this.locks.set(scopeKey, {
          _id: scopeKey,
          lockOwner: null,
          lockAcquiredAt: null,
          lockExpiresAt: null,
        });
      }
    }
  }

  async commitReservation(params: {
    reservationId: string;
    generationId: string;
    attemptId: string;
  }): Promise<{ ok: true } | { ok: false; reason: 'reservation_conflict' | 'not_found' }> {
    const doc = this.reservations.get(params.reservationId);
    if (!doc) return { ok: false, reason: 'not_found' };
    if (
      doc.status === 'COMMITTED' &&
      doc.generationId === params.generationId &&
      doc.attemptId === params.attemptId
    ) {
      return { ok: true };
    }
    const now = new Date();
    if (
      doc.status !== 'RESERVED' ||
      doc.generationId !== params.generationId ||
      doc.attemptId !== params.attemptId ||
      !doc.leaseExpiresAt ||
      doc.leaseExpiresAt.getTime() <= now.getTime()
    ) {
      return { ok: false, reason: 'reservation_conflict' };
    }
    doc.status = 'COMMITTED';
    doc.committedAt = now;
    doc.leaseExpiresAt = null;
    return { ok: true };
  }

  async releaseReservation(params: {
    reservationId: string;
    generationId: string;
    attemptId: string;
    reason: string;
  }): Promise<boolean> {
    const doc = this.reservations.get(params.reservationId);
    if (
      !doc ||
      doc.status !== 'RESERVED' ||
      doc.generationId !== params.generationId ||
      doc.attemptId !== params.attemptId
    ) {
      return false;
    }
    doc.status = 'RELEASED';
    doc.releasedAt = new Date();
    doc.releaseReason = params.reason;
    doc.leaseExpiresAt = null;
    return true;
  }

  async releaseCommittedReservation(params: {
    reservationId: string;
    generationId: string;
    attemptId: string;
    reason: string;
  }): Promise<boolean> {
    const doc = this.reservations.get(params.reservationId);
    if (
      !doc ||
      doc.status !== 'COMMITTED' ||
      doc.generationId !== params.generationId ||
      doc.attemptId !== params.attemptId
    ) {
      return false;
    }
    doc.status = 'RELEASED';
    doc.releasedAt = new Date();
    doc.releaseReason = params.reason;
    doc.leaseExpiresAt = null;
    return true;
  }

  async recoverExpiredReservations(before: Date): Promise<number> {
    let count = 0;
    for (const doc of this.reservations.values()) {
      if (
        doc.status === 'RESERVED' &&
        doc.leaseExpiresAt &&
        doc.leaseExpiresAt.getTime() <= before.getTime()
      ) {
        doc.status = 'EXPIRED';
        doc.releasedAt = before;
        doc.releaseReason = 'lease_expired';
        count++;
      }
    }
    return count;
  }

  /** Inspection helper for tests. */
  listAll(): NoveltyReservationDoc[] {
    return [...this.reservations.values()];
  }

  /** Backdate a reservation's lease for expiry-recovery testing. */
  setLeaseForTest(reservationId: string, leaseExpiresAt: Date): void {
    const doc = this.reservations.get(reservationId);
    if (doc) doc.leaseExpiresAt = leaseExpiresAt;
  }
}
