// ============================================================================
// lib/generation/mongo-repository.ts
//
// MongoDB implementation of the generation persistence port.
//
// DEPLOYMENT ASSUMPTION (verified read-only for Phase 2G.32):
//   localhost:27017 is a standalone mongod �?" `hello.setName` is null. MongoDB
//   multi-document transactions require a replica set or mongos and are NOT
//   available. This repository therefore uses:
//
//     1. attempt-scoped staging rows (classSchedules.generationAttemptId), and
//     2. a single-document conditional promotion on generationSessions.
//
//   A normal transactional read (the previous implementation) does not take a
//   write lock and cannot fence a stale worker. A conditional UPDATE of the
//   generation document does. Every batch of staging rows is preceded by such
//   a write; promotion requires status=GENERATING, the exact attempt id, a
//   live lease, and the exact expected row count.
//
//   If the deployment is later moved to a replica set, the same protocol is
//   still correct; transactions can then additionally group staging batches
//   but are not required for correctness of the active result.
// ============================================================================

import type { Collection, Db, Document } from 'mongodb';
import type {
  AttemptScopedScheduleRow,
  GenerationDoc,
  LeaseRecoveryResult,
  PersistencePort,
} from './worker';
import type { GenerationStatus } from '../../components/shared/api';
import {
  classifyExpiredAttempt,
  type AttemptPersistenceStatus,
} from './state.ts';
import {
  computeStructuralIdentityV1,
  EMPTY_SHA256_HEX,
} from './structural-identity.ts';
import { buildScopeKey } from './fingerprints.ts';
import {
  NOVELTY_RESERVATIONS_COLLECTION,
  type NoveltyReservationDoc,
} from './novelty-reservation.ts';
import { classifyFailureCode, sanitizeFailureMessage } from './failure-diagnostics.ts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const GENERATION_SESSIONS_COLLECTION = 'generationSessions';
export const CLASS_SCHEDULES_COLLECTION = 'classSchedules';

type GenerationRecord = GenerationDoc & Document;

function toGenerationDoc(value: GenerationRecord | null): GenerationDoc | null {
  return value ? (value as GenerationDoc) : null;
}

function isDuplicateKeyError(error: unknown): boolean {
  const e = error as { code?: number; writeErrors?: { code?: number }[] };
  if (e?.code === 11000) return true;
  return Array.isArray(e?.writeErrors) && e.writeErrors.every((w) => w.code === 11000);
}

function truncateReport(report: string): string {
  return report.length > 8000 ? report.slice(0, 8000) : report;
}

export class MongoGenerationRepository implements PersistencePort {
  private readonly generations: Collection<GenerationRecord>;
  private readonly schedules: Collection<AttemptScopedScheduleRow & Document>;
  private readonly noveltyReservations: Collection<NoveltyReservationDoc & Document>;

  constructor(db: Db) {
    this.generations = db.collection<GenerationRecord>(GENERATION_SESSIONS_COLLECTION);
    this.schedules = db.collection<AttemptScopedScheduleRow & Document>(
      CLASS_SCHEDULES_COLLECTION,
    );
    this.noveltyReservations = db.collection<NoveltyReservationDoc & Document>(
      NOVELTY_RESERVATIONS_COLLECTION,
    );
  }

  async claimGeneration(params: {
    generationId: string;
    expectedStatuses: GenerationStatus[];
    attemptId: string;
    leaseExpiresAt: Date;
  }): Promise<
    | { ok: true; doc: GenerationDoc }
    | { ok: false; reason: 'not_found' | 'not_claimable' | 'already_claimed' }
  > {
    const now = new Date();
    // Pipeline update so the republish context is captured atomically at claim:
    // a generation that was PUBLISHED beforehand keeps the previous attempt.
    const doc = await this.generations.findOneAndUpdate(
      {
        _id: params.generationId,
        status: { $in: params.expectedStatuses },
      },
      [
        {
          $set: {
            status: 'GENERATING',
            republishPreviousAttemptId: {
              $cond: [
                { $eq: ['$status', 'PUBLISHED'] },
                { $ifNull: ['$generationAttemptId', null] },
                null,
              ],
            },
            republishPreviousPublishedAt: {
              $cond: [
                { $eq: ['$status', 'PUBLISHED'] },
                { $ifNull: ['$publishedAt', null] },
                null,
              ],
            },
            generationAttemptId: params.attemptId,
            leaseExpiresAt: params.leaseExpiresAt,
            startedAt: now,
            attemptStartedAt: now,
            persistenceStatus: 'CLAIMED',
            expectedScheduleCount: null,
            persistedScheduleCount: 0,
            persistenceStartedAt: null,
            persistenceCompletedAt: null,
            resultHash: null,
            integrityVersion: null,
            lastError: null,
            failureReport: null,
            finishedAt: null,
            abandonedAt: null,
            jobState: 'CLAIMED',
          },
        },
      ] as never,
      { returnDocument: 'after' },
    );

    if (!doc) {
      const existing = await this.generations.findOne({ _id: params.generationId });
      if (!existing) return { ok: false, reason: 'not_found' };
      return { ok: false, reason: 'not_claimable' };
    }
    return { ok: true, doc: doc as GenerationDoc };
  }

  async markSolving(params: {
    generationId: string;
    attemptId: string;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }> {
    const now = new Date();
    const doc = await this.generations.findOneAndUpdate(
      {
        _id: params.generationId,
        status: 'GENERATING',
        generationAttemptId: params.attemptId,
        persistenceStatus: 'CLAIMED',
        leaseExpiresAt: { $gt: now },
      },
      { $set: { persistenceStatus: 'SOLVING' } },
      { returnDocument: 'after', projection: { _id: 1 } },
    );
    if (!doc) return this.staleOrMissing(params.generationId);
    return { ok: true };
  }

  async beginPersistence(params: {
    generationId: string;
    attemptId: string;
    expectedScheduleCount: number;
    resultHash: string;
    noveltyEnforced?: boolean;
    noveltyReservationId?: string | null;
    structuralIdentity?: string | null;
    configFingerprint?: string | null;
    inputFingerprint?: string | null;
  }): Promise<
    { ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' | 'invalid_state' }
  > {
    const now = new Date();
    const doc = await this.generations.findOneAndUpdate(
      {
        _id: params.generationId,
        status: 'GENERATING',
        generationAttemptId: params.attemptId,
        persistenceStatus: { $in: ['CLAIMED', 'SOLVING'] },
        leaseExpiresAt: { $gt: now },
      },
      {
        $set: {
          persistenceStatus: 'PERSISTING',
          expectedScheduleCount: params.expectedScheduleCount,
          persistedScheduleCount: 0,
          persistenceStartedAt: now,
          persistenceCompletedAt: null,
          resultHash: params.resultHash,
          integrityVersion: 1,
          lastError: null,
          noveltyErrorCode: null,
          ...(params.noveltyEnforced !== undefined
            ? { noveltyEnforced: params.noveltyEnforced }
            : {}),
          ...(params.noveltyReservationId !== undefined
            ? { noveltyReservationId: params.noveltyReservationId }
            : {}),
          ...(params.structuralIdentity !== undefined
            ? { structuralIdentity: params.structuralIdentity }
            : {}),
          ...(params.configFingerprint !== undefined
            ? { configFingerprint: params.configFingerprint }
            : {}),
          ...(params.inputFingerprint !== undefined
            ? { inputFingerprint: params.inputFingerprint }
            : {}),
        },
      },
      { returnDocument: 'after', projection: { _id: 1 } },
    );
    if (!doc) {
      const existing = await this.generations.findOne({ _id: params.generationId });
      if (!existing) return { ok: false, reason: 'not_found' };
      return { ok: false, reason: 'stale_worker' };
    }
    return { ok: true };
  }

  async insertSchedules(
    schedules: AttemptScopedScheduleRow[],
  ): Promise<
    { ok: true; inserted: number } | { ok: false; reason: 'stale_worker' | 'not_found' }
  > {
    if (schedules.length === 0) return { ok: true, inserted: 0 };

    const generationId = schedules[0].generationId;
    const attemptId = schedules[0].generationAttemptId;
    for (const row of schedules) {
      if (row.generationId !== generationId || row.generationAttemptId !== attemptId) {
        throw new Error('insertSchedules received rows from more than one attempt');
      }
    }

    const now = new Date();

    // REAL fence write. This is the operation that conflicts with a concurrent
    // claim/recovery of the same generation document. It is intentionally not
    // a read: a read in a transaction (or a standalone read) takes no write
    // lock and cannot prevent a stale worker from inserting.
    const fence = await this.generations.findOneAndUpdate(
      {
        _id: generationId,
        status: 'GENERATING',
        generationAttemptId: attemptId,
        persistenceStatus: 'PERSISTING',
        leaseExpiresAt: { $gt: now },
      },
      { $set: { lastPersistedAt: now } },
      { returnDocument: 'after', projection: { _id: 1 } },
    );
    if (!fence) {
      const existing = await this.generations.findOne({ _id: generationId });
      return { ok: false, reason: existing ? 'stale_worker' : 'not_found' };
    }

    // Idempotent staging upsert. IDs are deterministic per
    // (generation, attempt, index), so a duplicate persistence request cannot
    // create duplicates. `$setOnInsert` leaves an already-staged row intact.
    try {
      await this.schedules.bulkWrite(
        schedules.map((row) => ({
          updateOne: {
            filter: { _id: row._id },
            update: { $setOnInsert: row as Document },
            upsert: true,
          },
        })),
        { ordered: false },
      );
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      // A concurrent identical upsert already inserted the row. That is a
      // successful idempotent outcome.
    }

    // Recompute the counter from the rows that actually exist. Incrementing by
    // batch size would double-count a retried batch even though the upsert is
    // idempotent, and promotion compares this count with the real row count.
    const staged = await this.countAttemptSchedules(generationId, attemptId);
    await this.generations.updateOne(
      {
        _id: generationId,
        status: 'GENERATING',
        generationAttemptId: attemptId,
        persistenceStatus: 'PERSISTING',
      },
      { $set: { persistedScheduleCount: staged } },
    );

    return { ok: true, inserted: schedules.length };
  }

  async readAttemptSchedules(
    generationId: string,
    attemptId: string,
  ): Promise<AttemptScopedScheduleRow[]> {
    return this.schedules
      .find({ generationId, generationAttemptId: attemptId })
      .toArray();
  }

  async discardAttemptSchedules(
    generationId: string,
    attemptId: string,
  ): Promise<number> {
    const result = await this.schedules.deleteMany({
      generationId,
      generationAttemptId: attemptId,
    });
    return result.deletedCount ?? 0;
  }

  async completeGeneration(params: {
    generationId: string;
    attemptId: string;
    expectedScheduleCount: number;
    resultHash: string;
    finishedAt: Date;
    structuralIdentity?: string | null;
    configFingerprint?: string | null;
    inputFingerprint?: string | null;
    validateRows?: (rows: AttemptScopedScheduleRow[]) => string[];
  }): Promise<
    | { ok: true; idempotent?: boolean }
    | {
        ok: false;
        reason:
          | 'stale_worker'
          | 'not_found'
          | 'incomplete_persistence'
          | 'result_hash_mismatch'
          | 'invalid_state'
          | 'integrity_failed';
      }
  > {
    const existing = await this.generations.findOne({ _id: params.generationId });
    if (!existing) return { ok: false, reason: 'not_found' };

    // An in-place re-solve of a PUBLISHED timetable flips back to PUBLISHED at
    // promotion instead of COMPLETED: the live timetable is replaced atomically.
    const republishAttemptId =
      typeof existing.republishPreviousAttemptId === 'string' && existing.republishPreviousAttemptId.length > 0
        ? existing.republishPreviousAttemptId
        : null;

    if (
      (existing.status === 'COMPLETED' || existing.status === 'PUBLISHED') &&
      existing.generationAttemptId === params.attemptId
    ) {
      return { ok: true, idempotent: true };
    }
    if (
      existing.status !== 'GENERATING' ||
      existing.generationAttemptId !== params.attemptId
    ) {
      return { ok: false, reason: 'stale_worker' };
    }
    if (
      existing.persistenceStatus !== 'PERSISTING' &&
      existing.persistenceStatus !== 'PERSISTED'
    ) {
      return { ok: false, reason: 'invalid_state' };
    }
    if (
      typeof existing.expectedScheduleCount === 'number' &&
      existing.expectedScheduleCount !== params.expectedScheduleCount
    ) {
      return { ok: false, reason: 'invalid_state' };
    }
    if (existing.resultHash && existing.resultHash !== params.resultHash) {
      return { ok: false, reason: 'result_hash_mismatch' };
    }

    const actual = await this.countAttemptSchedules(
      params.generationId,
      params.attemptId,
    );
    if (actual !== params.expectedScheduleCount) {
      return { ok: false, reason: 'incomplete_persistence' };
    }

    // Independent validator on the exact staged rows. The callback is supplied
    // by the worker and does not reuse any solver conflict helper. A non-empty
    // error list blocks promotion without changing the generation state; the
    // worker then discards the staging rows and marks the attempt failed.
    if (params.validateRows) {
      const stagedRows = await this.readAttemptSchedules(
        params.generationId,
        params.attemptId,
      );
      const errors = params.validateRows(stagedRows);
      if (errors.length > 0) {
        return { ok: false, reason: 'integrity_failed' };
      }
    }

    const now = params.finishedAt;
    const promoted = await this.generations.findOneAndUpdate(
      {
        _id: params.generationId,
        status: 'GENERATING',
        generationAttemptId: params.attemptId,
        persistenceStatus: { $in: ['PERSISTING', 'PERSISTED'] },
        leaseExpiresAt: { $gt: now },
        expectedScheduleCount: params.expectedScheduleCount,
        $or: [
          { resultHash: params.resultHash },
          { resultHash: null },
          { resultHash: { $exists: false } },
        ],
      },
      {
        $set: {
          status: republishAttemptId ? 'PUBLISHED' : 'COMPLETED',
          persistenceStatus: 'COMPLETED',
          persistedScheduleCount: actual,
          persistenceCompletedAt: now,
          finishedAt: now,
          updatedAt: now,
          resultHash: params.resultHash,
          lastError: null,
          jobState: 'COMPLETED',
          republishPreviousAttemptId: null,
          republishPreviousPublishedAt: null,
          ...(params.structuralIdentity ? { structuralIdentity: params.structuralIdentity } : {}),
          ...(params.configFingerprint ? { configFingerprint: params.configFingerprint } : {}),
          ...(params.inputFingerprint ? { inputFingerprint: params.inputFingerprint } : {}),
        },
      },
      { returnDocument: 'after' },
    );

    if (!promoted) {
      const after = await this.generations.findOne({ _id: params.generationId });
      if (!after) return { ok: false, reason: 'not_found' };
      if (
        (after.status === 'COMPLETED' || after.status === 'PUBLISHED') &&
        after.generationAttemptId === params.attemptId
      ) {
        return { ok: true, idempotent: true };
      }
      return { ok: false, reason: 'stale_worker' };
    }
    return { ok: true };
  }

  async failGeneration(params: {
    generationId: string;
    attemptId: string;
    failureReport: string;
    finishedAt: Date;
    noveltyErrorCode?: string | null;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }> {
    const existing = await this.generations.findOne({ _id: params.generationId });
    if (!existing) return { ok: false, reason: 'not_found' };
    if (
      (existing.status === 'FAILED' || existing.status === 'PUBLISHED') &&
      existing.generationAttemptId === params.attemptId
    ) {
      return { ok: true };
    }

    // An in-place re-solve that fails must never take the published timetable
    // with it: restore PUBLISHED with the previous attempt atomically.
    const republishAttemptId =
      typeof existing.republishPreviousAttemptId === 'string' && existing.republishPreviousAttemptId.length > 0
        ? existing.republishPreviousAttemptId
        : null;

    const safeReport = truncateReport(sanitizeFailureMessage(params.failureReport, 8000));
    const resolvedErrorCode = classifyFailureCode(params.noveltyErrorCode, params.failureReport);

    const now = new Date();
    const doc = await this.generations.findOneAndUpdate(
      {
        _id: params.generationId,
        status: 'GENERATING',
        generationAttemptId: params.attemptId,
        leaseExpiresAt: { $gt: now },
      },
      {
        $set: republishAttemptId
          ? {
              status: 'PUBLISHED',
              generationAttemptId: republishAttemptId,
              persistenceStatus: 'COMPLETED',
              failureReport: safeReport,
              lastError: safeReport,
              noveltyErrorCode: resolvedErrorCode,
              finishedAt: params.finishedAt,
              persistenceCompletedAt: params.finishedAt,
              jobState: 'FAILED',
              republishPreviousAttemptId: null,
              republishPreviousPublishedAt: null,
            }
          : {
              status: 'FAILED',
              persistenceStatus: 'FAILED',
              failureReport: safeReport,
              lastError: safeReport,
              noveltyErrorCode: resolvedErrorCode,
              finishedAt: params.finishedAt,
              persistenceCompletedAt: params.finishedAt,
              jobState: 'FAILED',
            },
      },
      { returnDocument: 'after' },
    );

    if (!doc) {
      const after = await this.generations.findOne({ _id: params.generationId });
      if (!after) return { ok: false, reason: 'not_found' };
      if (
        ((after.status === 'FAILED' && after.generationAttemptId === params.attemptId) ||
          (after.status === 'PUBLISHED' && republishAttemptId !== null &&
            after.generationAttemptId === republishAttemptId))
      ) {
        return { ok: true };
      }
      return { ok: false, reason: 'stale_worker' };
    }
    return { ok: true };
  }

  async renewLease(params: {
    generationId: string;
    attemptId: string;
    leaseExpiresAt: Date;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }> {
    const now = new Date();
    const doc = await this.generations.findOneAndUpdate(
      {
        _id: params.generationId,
        status: 'GENERATING',
        generationAttemptId: params.attemptId,
        leaseExpiresAt: { $gt: now },
      },
      { $set: { leaseExpiresAt: params.leaseExpiresAt } },
      { returnDocument: 'after', projection: { _id: 1 } },
    );
    if (!doc) return this.staleOrMissing(params.generationId);
    return { ok: true };
  }

  async recoverExpiredLeases(params: { before: Date }): Promise<LeaseRecoveryResult[]> {
    const expired = await this.generations
      .find({
        status: 'GENERATING',
        leaseExpiresAt: { $lt: params.before },
      })
      .toArray();

    const results: LeaseRecoveryResult[] = [];
    const now = new Date();

    for (const raw of expired) {
      const doc = raw as GenerationDoc;
      const attemptId = doc.generationAttemptId ?? null;
      if (!attemptId) {
        const reset = await this.generations.findOneAndUpdate(
          {
            _id: doc._id,
            status: 'GENERATING',
            generationAttemptId: null,
            leaseExpiresAt: { $lt: params.before },
          },
          { $set: { status: 'PENDING', persistenceStatus: 'ABANDONED' } },
          { returnDocument: 'after', projection: { _id: 1 } },
        );
        results.push({
          generationId: doc._id,
          attemptId: null,
          action: reset ? 'reset' : 'race_retry',
        });
        continue;
      }

      const actual = await this.countAttemptSchedules(doc._id, attemptId);
      let action = classifyExpiredAttempt({
        snapshot: doc,
        actualScheduleCount: actual,
        now,
        expectedAttemptId: attemptId,
        before: params.before,
      });

      // Recovery is a promotion path, but it has no solver input context with
      // which to rerun the independent checker. It therefore only promotes an
      // attempt that carries the pre-persist integrity attestation. A legacy
      // (pre-fix) or otherwise unattested fully-staged attempt is abandoned
      // and its staging rows are discarded, never promoted.
      const unattested = action === 'promote' && (doc.integrityVersion ?? 0) < 1;
      if (unattested) action = 'abandon';

      const republishAttemptId =
        typeof doc.republishPreviousAttemptId === 'string' && doc.republishPreviousAttemptId.length > 0
          ? doc.republishPreviousAttemptId
          : null;
      if (action === 'promote') {
        // PHASE 32 (P31-B2) — Critical recovery fencing for novelty-enforced
        // attempts. An expired generation MUST NEVER be promoted to COMPLETED
        // unless its structural identity, fingerprints, recomputed row hash,
        // and novelty reservation ownership/commit are all verified.
        const requiresNoveltyCheck =
          doc.noveltyEnforced === true ||
          Boolean(doc.noveltyReservationId) ||
          Boolean(doc.structuralIdentity) ||
          Boolean(doc.configFingerprint) ||
          Boolean(doc.inputFingerprint);

        let recoveryFailureReason: string | null = null;
        if (requiresNoveltyCheck) {
          const storedId = doc.structuralIdentity ?? null;
          const storedCfgFp = doc.configFingerprint ?? null;
          const storedInpFp = doc.inputFingerprint ?? null;
          const reservationId = doc.noveltyReservationId ?? null;

          if (!storedId || !SHA256_HEX_RE.test(storedId) || storedId === EMPTY_SHA256_HEX) {
            recoveryFailureReason = 'missing_or_invalid_structural_identity';
          } else if (!storedCfgFp || !storedInpFp) {
            recoveryFailureReason = 'missing_fingerprints';
          } else if (!reservationId) {
            recoveryFailureReason = 'missing_novelty_reservation_id';
          } else {
            const stagedRows = await this.readAttemptSchedules(doc._id, attemptId);
            let recomputedId: string | null = null;
            try {
              recomputedId =
                stagedRows.length > 0 ? computeStructuralIdentityV1(stagedRows).identity : null;
            } catch {
              recomputedId = null;
            }
            if (!recomputedId || recomputedId !== storedId) {
              recoveryFailureReason = 'structural_identity_mismatch';
            } else {
              const resDoc = await this.noveltyReservations.findOne({ _id: reservationId });
              const expectedScopeKey = buildScopeKey(storedCfgFp, storedInpFp);
              if (!resDoc) {
                recoveryFailureReason = 'novelty_reservation_not_found';
              } else if (resDoc.generationId !== doc._id) {
                recoveryFailureReason = 'reservation_generation_mismatch';
              } else if (resDoc.attemptId !== attemptId) {
                recoveryFailureReason = 'reservation_attempt_mismatch';
              } else if (
                resDoc.configFingerprint !== storedCfgFp ||
                resDoc.inputFingerprint !== storedInpFp ||
                resDoc.scopeKey !== expectedScopeKey
              ) {
                recoveryFailureReason = 'reservation_fingerprint_mismatch';
              } else if (resDoc.structuralIdentity !== storedId) {
                recoveryFailureReason = 'reservation_identity_mismatch';
              } else if (resDoc.status === 'COMMITTED') {
                // Reservation already atomically committed for this exact attempt.
              } else if (
                resDoc.status === 'RESERVED' &&
                resDoc.leaseExpiresAt &&
                resDoc.leaseExpiresAt > now
              ) {
                // Atomically commit the still-live reservation before promoting.
                const commitRes = await this.noveltyReservations.updateOne(
                  {
                    _id: reservationId,
                    generationId: doc._id,
                    attemptId,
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
                if (commitRes.matchedCount !== 1) {
                  recoveryFailureReason = 'reservation_commit_race_lost';
                }
              } else {
                recoveryFailureReason = `reservation_not_valid_for_promotion:${resDoc.status}`;
              }
            }
          }
        }

        if (recoveryFailureReason) {
          await this.discardAttemptSchedules(doc._id, attemptId);
          if (doc.noveltyReservationId) {
            await this.noveltyReservations
              .updateOne(
                {
                  _id: doc.noveltyReservationId,
                  generationId: doc._id,
                  attemptId,
                  status: 'RESERVED',
                },
                {
                  $set: {
                    status: 'RELEASED',
                    releasedAt: now,
                    releaseReason: `recovery_abandoned:${recoveryFailureReason}`,
                    leaseExpiresAt: null,
                  },
                },
              )
              .catch(() => undefined);
          }
          const report = `recovery_required: expired attempt could not be promoted (${recoveryFailureReason})`;
          const markedFailed = await this.generations.findOneAndUpdate(
            {
              _id: doc._id,
              status: 'GENERATING',
              generationAttemptId: attemptId,
              leaseExpiresAt: { $lt: params.before },
            },
            {
              $set: republishAttemptId
                ? {
                    status: 'PUBLISHED',
                    generationAttemptId: republishAttemptId,
                    persistenceStatus: 'COMPLETED',
                    failureReport: report,
                    lastError: report,
                    noveltyErrorCode: 'recovery_required',
                    finishedAt: now,
                    jobState: 'FAILED',
                    republishPreviousAttemptId: null,
                    republishPreviousPublishedAt: null,
                  }
                : {
                    status: 'FAILED',
                    persistenceStatus: 'ABANDONED',
                    failureReport: report,
                    lastError: report,
                    noveltyErrorCode: 'recovery_required',
                    finishedAt: now,
                    jobState: 'FAILED',
                  },
            },
            { returnDocument: 'after', projection: { _id: 1 } },
          );
          results.push({
            generationId: doc._id,
            attemptId,
            action: markedFailed ? 'abandoned' : await this.raceAction(doc._id, attemptId),
            expectedScheduleCount: doc.expectedScheduleCount ?? null,
            persistedScheduleCount: actual,
            reason: `recovery_required:${recoveryFailureReason}`,
          });
          continue;
        }

        const promoted = await this.generations.findOneAndUpdate(
          {
            _id: doc._id,
            status: 'GENERATING',
            generationAttemptId: attemptId,
            persistenceStatus: { $in: ['PERSISTING', 'PERSISTED'] },
            leaseExpiresAt: { $lt: params.before },
            expectedScheduleCount: actual,
            resultHash: { $ne: null },
            integrityVersion: 1,
          },
          {
            $set: {
              status: republishAttemptId ? 'PUBLISHED' : 'COMPLETED',
              persistenceStatus: 'COMPLETED',
              persistedScheduleCount: actual,
              persistenceCompletedAt: now,
              finishedAt: now,
              updatedAt: now,
              lastError: null,
              noveltyErrorCode: null,
              jobState: 'COMPLETED',
              republishPreviousAttemptId: null,
              republishPreviousPublishedAt: null,
              ...(doc.structuralIdentity ? { structuralIdentity: doc.structuralIdentity } : {}),
              ...(doc.configFingerprint ? { configFingerprint: doc.configFingerprint } : {}),
              ...(doc.inputFingerprint ? { inputFingerprint: doc.inputFingerprint } : {}),
            },
          },
          { returnDocument: 'after' },
        );
        results.push({
          generationId: doc._id,
          attemptId,
          action: promoted ? 'promoted' : await this.raceAction(doc._id, attemptId),
          expectedScheduleCount: doc.expectedScheduleCount ?? null,
          persistedScheduleCount: actual,
        });
        continue;
      }

      if (action === 'reset_no_schedules' || action === 'abandon') {
        if (unattested) {
          await this.discardAttemptSchedules(doc._id, attemptId);
        }
        const reason = unattested
          ? 'integrity_attestation_missing'
          : action === 'reset_no_schedules'
            ? 'lease_expired_before_persistence'
            : 'partial_persistence_abandoned';
        const reset = await this.generations.findOneAndUpdate(
          {
            _id: doc._id,
            status: 'GENERATING',
            generationAttemptId: attemptId,
            leaseExpiresAt: { $lt: params.before },
          },
          {
            $set: republishAttemptId
              ? {
                  status: 'PUBLISHED',
                  persistenceStatus: 'COMPLETED',
                  generationAttemptId: republishAttemptId,
                  lastAbandonedAttemptId: attemptId,
                  leaseExpiresAt: null,
                  startedAt: null,
                  abandonedAt: now,
                  expectedScheduleCount: null,
                  persistedScheduleCount: unattested ? 0 : actual,
                  persistenceStartedAt: null,
                  persistenceCompletedAt: null,
                  resultHash: null,
                  integrityVersion: null,
                  lastError: `republish_${reason}`,
                  failureReport: null,
                  finishedAt: now,
                  jobState: 'FAILED',
                  republishPreviousAttemptId: null,
                  republishPreviousPublishedAt: null,
                }
              : {
                  status: 'PENDING',
                  persistenceStatus: 'ABANDONED',
                  generationAttemptId: null,
                  lastAbandonedAttemptId: attemptId,
                  leaseExpiresAt: null,
                  startedAt: null,
                  abandonedAt: now,
                  expectedScheduleCount: null,
                  persistedScheduleCount: unattested ? 0 : actual,
                  persistenceStartedAt: null,
                  persistenceCompletedAt: null,
                  resultHash: null,
                  integrityVersion: null,
                  lastError: reason,
                  failureReport: null,
                  finishedAt: null,
                  jobState: 'QUEUED',
                  queuedAt: now,
                },
          },
          { returnDocument: 'after' },
        );
        const resetAction: LeaseRecoveryResult['action'] = republishAttemptId
          ? 'abandoned'
          : action === 'reset_no_schedules'
            ? 'reset'
            : 'abandoned';
        results.push({
          generationId: doc._id,
          attemptId,
          action: reset ? resetAction : await this.raceAction(doc._id, attemptId),
          expectedScheduleCount: doc.expectedScheduleCount ?? null,
          persistedScheduleCount: unattested ? 0 : actual,
          reason,
        });
        continue;
      }

      results.push({
        generationId: doc._id,
        attemptId,
        action:
          action === 'already_terminal'
            ? 'already_terminal'
            : action === 'attempt_replaced'
              ? 'attempt_replaced'
              : await this.raceAction(doc._id, attemptId),
        expectedScheduleCount: doc.expectedScheduleCount ?? null,
        persistedScheduleCount: actual,
      });
    }

    return results;
  }

  async abandonAttempt(params: {
    generationId: string;
    attemptId: string;
    reason: string;
    now: Date;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }> {
    const existing = await this.generations.findOne({ _id: params.generationId });
    if (!existing) return { ok: false, reason: 'not_found' };
    if (
      (existing.status === 'PENDING' && existing.lastAbandonedAttemptId === params.attemptId) ||
      (existing.status === 'PUBLISHED' &&
        typeof existing.lastAbandonedAttemptId === 'string' &&
        existing.lastAbandonedAttemptId === params.attemptId)
    ) {
      return { ok: true };
    }

    const republishAttemptId =
      typeof existing.republishPreviousAttemptId === 'string' && existing.republishPreviousAttemptId.length > 0
        ? existing.republishPreviousAttemptId
        : null;

    const actual = await this.countAttemptSchedules(
      params.generationId,
      params.attemptId,
    );
    const doc = await this.generations.findOneAndUpdate(
      {
        _id: params.generationId,
        status: 'GENERATING',
        generationAttemptId: params.attemptId,
      },
      {
        $set: republishAttemptId
          ? {
              status: 'PUBLISHED',
              generationAttemptId: republishAttemptId,
              persistenceStatus: 'COMPLETED',
              lastAbandonedAttemptId: params.attemptId,
              leaseExpiresAt: null,
              startedAt: null,
              abandonedAt: params.now,
              expectedScheduleCount: null,
              persistedScheduleCount: actual,
              persistenceStartedAt: null,
              persistenceCompletedAt: null,
              resultHash: null,
              integrityVersion: null,
              lastError: params.reason,
              failureReport: null,
              finishedAt: null,
              jobState: 'FAILED',
              queuedAt: params.now,
              republishPreviousAttemptId: null,
              republishPreviousPublishedAt: null,
            }
          : {
              status: 'PENDING',
              persistenceStatus: 'ABANDONED',
              generationAttemptId: null,
              lastAbandonedAttemptId: params.attemptId,
              leaseExpiresAt: null,
              startedAt: null,
              abandonedAt: params.now,
              expectedScheduleCount: null,
              persistedScheduleCount: actual,
              persistenceStartedAt: null,
              persistenceCompletedAt: null,
              resultHash: null,
              integrityVersion: null,
              lastError: params.reason,
              failureReport: null,
              finishedAt: null,
              jobState: 'QUEUED',
              queuedAt: params.now,
            },
      },
      { returnDocument: 'after', projection: { _id: 1 } },
    );

    if (!doc) {
      const after = await this.generations.findOne({ _id: params.generationId });
      if (!after) return { ok: false, reason: 'not_found' };
      if (
        (after.status === 'PENDING' && after.lastAbandonedAttemptId === params.attemptId) ||
        (after.status === 'PUBLISHED' && after.lastAbandonedAttemptId === params.attemptId)
      ) {
        return { ok: true };
      }
      return { ok: false, reason: 'stale_worker' };
    }
    return { ok: true };
  }

  async getGeneration(generationId: string): Promise<GenerationDoc | null> {
    const doc = await this.generations.findOne({ _id: generationId });
    return toGenerationDoc(doc);
  }

  async countAttemptSchedules(
    generationId: string,
    attemptId: string,
  ): Promise<number> {
    return this.schedules.countDocuments({
      generationId,
      generationAttemptId: attemptId,
    });
  }

  private async staleOrMissing(
    generationId: string,
  ): Promise<{ ok: false; reason: 'stale_worker' | 'not_found' }> {
    const existing = await this.generations.findOne(
      { _id: generationId },
      { projection: { _id: 1 } },
    );
    return { ok: false, reason: existing ? 'stale_worker' : 'not_found' };
  }

  private async raceAction(
    generationId: string,
    attemptId: string,
  ): Promise<'already_terminal' | 'attempt_replaced' | 'race_retry'> {
    const after = await this.generations.findOne(
      { _id: generationId },
      {
        projection: {
          status: 1,
          generationAttemptId: 1,
          persistenceStatus: 1,
        },
      },
    );
    if (!after) return 'race_retry';
    if (after.status !== 'GENERATING') return 'already_terminal';
    if (after.generationAttemptId !== attemptId) return 'attempt_replaced';
    return 'race_retry';
  }
}

export type {
  AttemptPersistenceStatus,
  GenerationDoc,
  AttemptScopedScheduleRow,
  LeaseRecoveryResult,
};
