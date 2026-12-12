// ============================================================================
// lib/generation/job-repository.ts
//
// MongoDB-backed durable generation job repository.
//
// All state changes are conditional single-document writes:
//   • claim is atomic and fenced by workerId + lease
//   • lease renewal is conditional on the current owner
//   • completion/failure cannot overwrite a terminal job
//   • retry count is bounded and exhausted jobs become DEAD_LETTER
// ============================================================================

import type { Collection, Db, Document } from 'mongodb';
import {
  DEFAULT_JOB_LEASE_MS,
  DEFAULT_MAX_JOB_RETRIES,
  isActiveJobStatus,
  isTerminalJobStatus,
  jobIdFor,
  nextRetryDelayMs,
  truncateJobError,
  type GenerationJobDoc,
  type GenerationJobStatus,
} from './jobs.ts';

export const GENERATION_JOBS_COLLECTION = 'generationJobs';

type JobRecord = GenerationJobDoc & Document;

export interface JobClaimResult {
  job: GenerationJobDoc;
}

export class MongoGenerationJobRepository {
  private readonly jobs: Collection<JobRecord>;

  constructor(db: Db, collectionName = GENERATION_JOBS_COLLECTION) {
    this.jobs = db.collection<JobRecord>(collectionName);
  }

  /** Deterministic upsert: duplicate enqueue requests cannot create duplicates. */
  async ensureJob(params: {
    generationId: string;
    termId: string;
    jobSequence: number;
    now?: Date;
    maxRetries?: number;
  }): Promise<GenerationJobDoc> {
    const now = params.now ?? new Date();
    const id = jobIdFor(params.generationId, params.jobSequence);
    await this.jobs.updateOne(
      { _id: id },
      {
        $setOnInsert: {
          _id: id,
          generationId: params.generationId,
          termId: params.termId,
          jobSequence: params.jobSequence,
          activeKey: params.generationId,
          status: 'PENDING',
          createdAt: now,
          updatedAt: now,
          availableAt: now,
          claimedAt: null,
          leaseExpiresAt: null,
          workerId: null,
          generationAttemptId: null,
          retryCount: 0,
          maxRetries: params.maxRetries ?? DEFAULT_MAX_JOB_RETRIES,
          lastError: null,
          completedAt: null,
        },
      },
      { upsert: true },
    );
    const job = await this.jobs.findOne({ _id: id });
    if (!job) throw new Error(`generation job ${id} disappeared after ensureJob`);
    return job as GenerationJobDoc;
  }

  async getJob(jobId: string): Promise<GenerationJobDoc | null> {
    const job = await this.jobs.findOne({ _id: jobId });
    return (job as GenerationJobDoc | null) ?? null;
  }

  async findActiveJob(generationId: string): Promise<GenerationJobDoc | null> {
    const job = await this.jobs.findOne(
      { generationId, status: { $in: ['PENDING', 'RETRY', 'CLAIMED', 'RUNNING'] } },
      { sort: { jobSequence: -1 } },
    );
    return (job as GenerationJobDoc | null) ?? null;
  }

  async findJobsForGeneration(generationId: string): Promise<GenerationJobDoc[]> {
    const rows = await this.jobs
      .find({ generationId })
      .sort({ jobSequence: 1 })
      .toArray();
    return rows as GenerationJobDoc[];
  }

  /**
   * PHASE_2G118 — stamp the dispatch authorization marker on a job.
   *
   * Called atomically (same method, single findOneAndUpdate) only from the
   * coordinator's explicit-Generate path. The marker is what makes a job
   * claimable by the automatic background worker. `null` is returned when
   * the job left the active states in a race (caller treats this as
   * unclaimable and cancels).
   */
  async markDispatchAuthorized(params: {
    jobId: string;
    requestedAt: Date;
    requestedBy: string;
    source: string;
    requestId: string;
  }): Promise<GenerationJobDoc | null> {
    const now = params.requestedAt;
    const result = await this.jobs.findOneAndUpdate(
      {
        _id: params.jobId,
        status: { $in: ['PENDING', 'RETRY', 'CLAIMED', 'RUNNING'] },
      },
      {
        $set: {
          dispatch: {
            state: 'AUTHORIZED',
            requestedAt: now,
            requestedBy: params.requestedBy,
            source: params.source,
            requestId: params.requestId,
          },
          updatedAt: now,
        },
      },
      { returnDocument: 'after' },
    );
    return (result as GenerationJobDoc | null) ?? null;
  }

  async listActiveJobs(limit = 100): Promise<GenerationJobDoc[]> {
    const rows = await this.jobs
      .find({ status: { $in: ['PENDING', 'RETRY', 'CLAIMED', 'RUNNING'] } })
      .sort({ availableAt: 1, createdAt: 1 })
      .limit(Math.max(1, limit))
      .toArray();
    return rows as GenerationJobDoc[];
  }

  /**
   * Atomically claim the oldest deliverable job.
   *
   * PENDING/RETRY jobs become available at `availableAt`; CLAIMED/RUNNING jobs
   * whose lease expired are stolen. Exhausted deliveries are moved to
   * DEAD_LETTER first, so a poison job cannot spin forever.
   *
   * PHASE_2G118 — `authorizedOnly: true` restricts every candidate (and the
   * DEAD_LETTER sweep) to jobs whose `dispatch.state` is 'AUTHORIZED' or
   * 'CLAIMED'. This is the automatic background worker's claim. Legacy
   * PENDING jobs (no dispatch marker) are never selected. The CLI dispatcher
   * leaves this option unset and claims exactly as before.
   */
  async claimNext(params: {
    now?: Date;
    workerId: string;
    leaseMs?: number;
    authorizedOnly?: boolean;
  }): Promise<GenerationJobDoc | null> {
    const now = params.now ?? new Date();
    const leaseMs = params.leaseMs ?? DEFAULT_JOB_LEASE_MS;
    const authorized = params.authorizedOnly === true;

    await this.jobs.updateMany(
      {
        status: { $in: ['CLAIMED', 'RUNNING'] },
        leaseExpiresAt: { $lt: now },
        $expr: { $gte: ['$retryCount', '$maxRetries'] },
        ...(authorized ? { 'dispatch.state': { $in: ['AUTHORIZED', 'CLAIMED'] } } : {}),
      },
      {
        $set: {
          status: 'DEAD_LETTER',
          workerId: null,
          leaseExpiresAt: null,
          updatedAt: now,
          completedAt: now,
          lastError: 'retry_budget_exhausted',
        },
        $unset: { activeKey: '' },
      },
    );

    const job = await this.jobs.findOneAndUpdate(
      {
        $and: [
          {
            status: { $in: ['PENDING', 'RETRY', 'CLAIMED', 'RUNNING'] },
          },
          ...(authorized
            ? [{ 'dispatch.state': { $in: ['AUTHORIZED', 'CLAIMED'] } }]
            : []),
          {
            $or: [
              { status: { $in: ['PENDING', 'RETRY'] }, availableAt: { $lte: now } },
              {
                status: { $in: ['CLAIMED', 'RUNNING'] },
                leaseExpiresAt: { $lt: now },
              },
            ],
          },
          { $expr: { $lt: ['$retryCount', '$maxRetries'] } },
        ],
      },
      {
        $set: {
          status: 'CLAIMED',
          workerId: params.workerId,
          claimedAt: now,
          leaseExpiresAt: new Date(now.getTime() + leaseMs),
          updatedAt: now,
          completedAt: null,
          lastError: null,
          ...(authorized ? { 'dispatch.state': 'CLAIMED' } : {}),
        },
        $inc: { retryCount: 1 },
      },
      {
        sort: { availableAt: 1, createdAt: 1 },
        returnDocument: 'after',
      },
    );

    return (job as GenerationJobDoc | null) ?? null;
  }

  /**
   * Atomically claim a specific job by ID with generation ID verification.
   *
   * Used for scoped generation where the caller wants to ensure a specific
   * job is claimed rather than the oldest PENDING job. All conditions are
   * checked atomically in a single findOneAndUpdate:
   *   - _id matches the requested job ID
   *   - generationId matches the specified session
   *   - status is PENDING, FAILED, or RETRY (claimable for retry)
   *   - retryCount < maxRetries (job not exhausted)
   *
   * If the job is already claimed or doesn't match, returns null.
   */
  async claimSpecificJob(params: {
    jobId: string;
    generationId: string;
    workerId: string;
    leaseMs?: number;
    now?: Date;
  }): Promise<GenerationJobDoc | null> {
    const now = params.now ?? new Date();
    const leaseMs = params.leaseMs ?? DEFAULT_JOB_LEASE_MS;

    const result = await this.jobs.findOneAndUpdate(
      {
        _id: params.jobId,
        generationId: params.generationId,
        status: { $in: ['PENDING', 'FAILED', 'RETRY'] },
        $expr: { $lt: ['$retryCount', '$maxRetries'] },
      },
      {
        $set: {
          status: 'CLAIMED',
          workerId: params.workerId,
          claimedAt: now,
          leaseExpiresAt: new Date(now.getTime() + leaseMs),
          updatedAt: now,
          completedAt: null,
          lastError: null,
        },
        $inc: { retryCount: 1 },
      },
      {
        returnDocument: 'after',
      },
    );

    return (result as GenerationJobDoc | null) ?? null;
  }

  /**
   * Release a claimed job back to PENDING status.
   *
   * Used when a scoped claim succeeds but the generation's scope does not
   * match the expected scope. The job is released back to PENDING so it can
   * be claimed by a correctly scoped caller.
   */
  async releaseJob(params: {
    jobId: string;
    workerId: string;
    now?: Date;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }> {
    const now = params.now ?? new Date();

    const result = await this.jobs.findOneAndUpdate(
      {
        _id: params.jobId,
        workerId: params.workerId,
        status: 'CLAIMED',
      },
      {
        $set: {
          status: 'PENDING',
          workerId: null,
          claimedAt: null,
          leaseExpiresAt: null,
          updatedAt: now,
        },
      },
      {
        returnDocument: 'after',
        projection: { _id: 1 },
      },
    );

    return result ? { ok: true } : { ok: false, reason: 'not_found' };
  }

  async markRunning(params: {
    jobId: string;
    workerId: string;
    generationAttemptId: string;
    now?: Date;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }> {
    const now = params.now ?? new Date();
    const result = await this.jobs.findOneAndUpdate(
      {
        _id: params.jobId,
        status: 'CLAIMED',
        workerId: params.workerId,
        leaseExpiresAt: { $gt: now },
      },
      {
        $set: {
          status: 'RUNNING',
          generationAttemptId: params.generationAttemptId,
          updatedAt: now,
        },
      },
      { returnDocument: 'after', projection: { _id: 1 } },
    );
    if (result) return { ok: true };
    return this.staleOrMissing(params.jobId);
  }

  async renewLease(params: {
    jobId: string;
    workerId: string;
    leaseMs?: number;
    now?: Date;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }> {
    const now = params.now ?? new Date();
    const leaseExpiresAt = new Date(now.getTime() + (params.leaseMs ?? DEFAULT_JOB_LEASE_MS));
    const result = await this.jobs.findOneAndUpdate(
      {
        _id: params.jobId,
        workerId: params.workerId,
        status: { $in: ['CLAIMED', 'RUNNING'] },
        leaseExpiresAt: { $gt: now },
      },
      { $set: { leaseExpiresAt, updatedAt: now } },
      { returnDocument: 'after', projection: { _id: 1 } },
    );
    if (result) return { ok: true };
    return this.staleOrMissing(params.jobId);
  }

  async completeJob(params: {
    jobId: string;
    workerId: string;
    generationAttemptId?: string | null;
    now?: Date;
  }): Promise<{ ok: true; idempotent?: boolean } | { ok: false; reason: 'stale_worker' | 'not_found' }> {
    const now = params.now ?? new Date();
    const existing = await this.jobs.findOne({ _id: params.jobId });
    if (!existing) return { ok: false, reason: 'not_found' };
    if (existing.status === 'COMPLETED') return { ok: true, idempotent: true };
    if (isTerminalJobStatus(existing.status as GenerationJobStatus)) {
      return { ok: false, reason: 'stale_worker' };
    }

    const result = await this.jobs.findOneAndUpdate(
      {
        _id: params.jobId,
        workerId: params.workerId,
        status: { $in: ['CLAIMED', 'RUNNING'] },
      },
      {
        $set: {
          status: 'COMPLETED',
          completedAt: now,
          leaseExpiresAt: null,
          updatedAt: now,
          lastError: null,
          generationAttemptId:
            params.generationAttemptId ?? existing.generationAttemptId ?? null,
          // The authorization was consumed; the job is terminal either way.
          ...(existing.dispatch ? { 'dispatch.state': 'CONSUMED' as const } : {}),
        },
        $unset: { activeKey: '' },
      },
      { returnDocument: 'after', projection: { _id: 1 } },
    );
    if (result) return { ok: true };
    const after = await this.jobs.findOne(
      { _id: params.jobId },
      { projection: { status: 1 } },
    );
    if (after?.status === 'COMPLETED') return { ok: true, idempotent: true };
    return { ok: false, reason: 'stale_worker' };
  }

  async failJob(params: {
    jobId: string;
    workerId: string;
    error: string;
    retryable: boolean;
    now?: Date;
  }): Promise<
    | { ok: true; status: 'RETRY' | 'FAILED' | 'DEAD_LETTER' | 'COMPLETED'; idempotent?: boolean }
    | { ok: false; reason: 'stale_worker' | 'not_found' }
  > {
    const now = params.now ?? new Date();
    const existing = await this.jobs.findOne({ _id: params.jobId });
    if (!existing) return { ok: false, reason: 'not_found' };
    if (existing.status === 'COMPLETED') {
      return { ok: true, status: 'COMPLETED', idempotent: true };
    }
    if (isTerminalJobStatus(existing.status as GenerationJobStatus)) {
      return { ok: false, reason: 'stale_worker' };
    }

    const shouldRetry =
      params.retryable && existing.retryCount < existing.maxRetries;
    const nextStatus: 'RETRY' | 'FAILED' | 'DEAD_LETTER' = shouldRetry
      ? 'RETRY'
      : params.retryable
        ? 'DEAD_LETTER'
        : 'FAILED';

    const result = await this.jobs.findOneAndUpdate(
      {
        _id: params.jobId,
        workerId: params.workerId,
        status: { $in: ['CLAIMED', 'RUNNING'] },
        leaseExpiresAt: { $gt: now },
      },
      {
        $set: {
          status: nextStatus,
          workerId: null,
          leaseExpiresAt: null,
          lastError: truncateJobError(params.error),
          updatedAt: now,
          availableAt: shouldRetry
            ? new Date(now.getTime() + nextRetryDelayMs(existing.retryCount))
            : existing.availableAt,
          completedAt: shouldRetry ? null : now,
        },
        ...(shouldRetry ? {} : { $unset: { activeKey: '' } }),
      },
      { returnDocument: 'after', projection: { _id: 1 } },
    );

    if (result) return { ok: true, status: nextStatus };
    return { ok: false, reason: 'stale_worker' };
  }

  async cancelJob(params: {
    jobId: string;
    reason: string;
    now?: Date;
  }): Promise<{ ok: true } | { ok: false; reason: 'terminal' | 'not_found' }> {
    const now = params.now ?? new Date();
    const existing = await this.jobs.findOne({ _id: params.jobId });
    if (!existing) return { ok: false, reason: 'not_found' };
    if (isTerminalJobStatus(existing.status as GenerationJobStatus)) {
      return { ok: false, reason: 'terminal' };
    }
    await this.jobs.updateOne(
      { _id: params.jobId, status: { $in: ['PENDING', 'RETRY', 'CLAIMED', 'RUNNING'] } },
      {
        $set: {
          status: 'CANCELLED',
          workerId: null,
          leaseExpiresAt: null,
          completedAt: now,
          updatedAt: now,
          lastError: truncateJobError(params.reason),
        },
        $unset: { activeKey: '' },
      },
    );
    return { ok: true };
  }

  async cancelActiveJobsForGeneration(
    generationId: string,
    reason: string,
    now = new Date(),
  ): Promise<number> {
    const result = await this.jobs.updateMany(
      {
        generationId,
        status: { $in: ['PENDING', 'RETRY', 'CLAIMED', 'RUNNING'] },
      },
      {
        $set: {
          status: 'CANCELLED',
          workerId: null,
          leaseExpiresAt: null,
          completedAt: now,
          updatedAt: now,
          lastError: truncateJobError(reason),
        },
        $unset: { activeKey: '' },
      },
    );
    return result.modifiedCount;
  }

  /**
   * Reconciliation-only settle. The caller has already established that the
   * generation is terminal or gone; ownership by a particular worker is no
   * longer required, but a terminal job is never overwritten.
   */
  async settleJob(params: {
    jobId: string;
    status: 'COMPLETED' | 'FAILED' | 'CANCELLED';
    reason?: string;
    now?: Date;
  }): Promise<boolean> {
    const now = params.now ?? new Date();
    const result = await this.jobs.updateOne(
      {
        _id: params.jobId,
        status: { $in: ['PENDING', 'RETRY', 'CLAIMED', 'RUNNING'] },
      },
      {
        $set: {
          status: params.status,
          workerId: null,
          leaseExpiresAt: null,
          completedAt: now,
          updatedAt: now,
          lastError: params.reason ? truncateJobError(params.reason) : null,
        },
        $unset: { activeKey: '' },
      },
    );
    return result.modifiedCount > 0;
  }

  async count(): Promise<number> {
    return this.jobs.countDocuments({});
  }

  async countByStatus(status: GenerationJobStatus): Promise<number> {
    return this.jobs.countDocuments({ status });
  }

  private async staleOrMissing(
    jobId: string,
  ): Promise<{ ok: false; reason: 'stale_worker' | 'not_found' }> {
    const existing = await this.jobs.findOne({ _id: jobId }, { projection: { _id: 1 } });
    return { ok: false, reason: existing ? 'stale_worker' : 'not_found' };
  }
}

export { isActiveJobStatus, isTerminalJobStatus };
