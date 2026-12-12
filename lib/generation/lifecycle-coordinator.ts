// ============================================================================
// lib/generation/lifecycle-coordinator.ts
//
// Coordinates the generation document, the durable job outbox, and the
// timetable lobby. All writes are conditional single-document operations
// because the configured MongoDB deployment is standalone (no transactions).
//
// Ordering (job-first outbox):
//   1. insert the deterministic job document
//   2. atomically project job state onto the generation and make it claimable
//   3. if step 2 loses a race (published/already generating), cancel the job
//
// A crash between 1 and 2 leaves an active job; dispatcher reconciliation
// re-opens a COMPLETED draft when the job is newer than the generation's
// finishedAt.
// ============================================================================

import { randomUUID } from 'node:crypto';
import type { Collection, Db, Document } from 'mongodb';
import type { GenerationDoc } from './worker.ts';
import type { GenerationJobDoc } from './jobs.ts';
import { isActiveJobStatus, jobIdFor } from './jobs.ts';
import { MongoGenerationJobRepository } from './job-repository.ts';

export const COORDINATOR_COLLECTIONS = {
  generationSessions: 'generationSessions',
  timetableLobbies: 'timetableLobbies',
} as const;

interface LobbyRecord extends Document {
  _id: string;
  termId: string;
  generationId: string | null;
  status: string;
  updatedAt: Date | string;
}

export type EnqueueResult =
  | { ok: true; job: GenerationJobDoc; generation: GenerationDoc; reused: boolean }
  | {
      ok: false;
      reason: 'not_found' | 'published' | 'generating' | 'invalid_state' | 'race_lost';
      generation?: GenerationDoc;
    };

export interface CoordinatorOptions {
  now?: () => Date;
  maxRetries?: number;
}

/** PHASE_2G118 — who authorized this explicit Generate action. */
export interface DispatchAuthorization {
  /** Authenticated actor id (users._id). */
  requestedBy: string;
  /** Origin, e.g. 'ui_generate'. */
  source: string;
}

export class GenerationLifecycleCoordinator {
  private readonly generations: Collection<GenerationDoc & Document>;
  private readonly lobbies: Collection<LobbyRecord>;
  private readonly jobs: MongoGenerationJobRepository;

  constructor(
    private readonly db: Db,
    private readonly options: CoordinatorOptions = {},
  ) {
    this.generations = db.collection<GenerationDoc & Document>(
      COORDINATOR_COLLECTIONS.generationSessions,
    );
    this.lobbies = db.collection<LobbyRecord>(COORDINATOR_COLLECTIONS.timetableLobbies);
    this.jobs = new MongoGenerationJobRepository(db);
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /**
   * PHASE_2G118 — stamp the dispatch authorization marker on a job (no-op
   * when the caller passed no authorize). Returns the (possibly stamped)
   * job, or null when the job left the active states in a race; callers
   * then fail the enqueue instead of queuing an unauthorized job.
   */
  private async stampForDispatch(
    job: GenerationJobDoc,
    authorize: DispatchAuthorization | undefined,
  ): Promise<GenerationJobDoc | null> {
    if (!authorize) return job;
    return this.jobs.markDispatchAuthorized({
      jobId: job._id,
      requestedAt: this.now(),
      requestedBy: authorize.requestedBy,
      source: authorize.source,
      requestId: randomUUID(),
    });
  }

  /**
   * Make a generation claimable and ensure exactly one durable job exists for
   * this regeneration. Idempotent for concurrent callers.
   *
   * PHASE_2G118 — when `authorize` is passed (the explicit, authenticated
   * user Generate action), the job's dispatch marker is stamped atomically
   * BEFORE the generation projection is applied, so the automatic background
   * worker never observes a job as claimable unless a real user action
   * explicitly authorized it. Historical jobs without the marker stay
   * invisible to the worker forever. `authorize` is optional: callers that
   * enqueue without an explicit user action (tests, migration scripts) keep
   * the pre-2G118 behaviour and produce un-authorized (unclaimable-by-
   * background-worker) jobs.
   */
  async enqueue(generationId: string, authorize?: DispatchAuthorization): Promise<EnqueueResult> {
    const now = this.now();
    const generation = await this.generations.findOne({ _id: generationId });
    if (!generation) return { ok: false, reason: 'not_found' };
    // PUBLISHED generations enqueue for an in-place re-solve (replaced atomically
    // at completion). The dispatcher separately refuses stale re-solve jobs, so
    // enqueuing a previously published timetable never re-runs it by accident.
    if (generation.status === 'GENERATING') {
      return { ok: false, reason: 'generating', generation };
    }
    if (
      generation.status !== 'PENDING' &&
      generation.status !== 'FAILED' &&
      generation.status !== 'COMPLETED' &&
      generation.status !== 'PUBLISHED'
    ) {
      return { ok: false, reason: 'invalid_state', generation };
    }

    const active = await this.jobs.findActiveJob(generationId);
    if (active) {
      const stamped = await this.stampForDispatch(active, authorize);
      if (!stamped) return this.unclaimableResult(generationId);
      const updated = await this.generations.findOneAndUpdate(
        { _id: generationId, status: { $in: ['PENDING', 'FAILED', 'COMPLETED', 'PUBLISHED'] } },
        {
          $set: {
            ...(generation.status === 'COMPLETED' ? { status: 'PENDING' as const } : {}),
            jobId: stamped._id,
            jobState: 'QUEUED',
            jobSequence: stamped.jobSequence,
            queuedAt: stamped.availableAt,
          },
        },
        { returnDocument: 'after' },
      );
      if (!updated) {
        // Reuse path: preserve the pre-existing unclaimableResult behaviour.
        // Never cancel a job that existed before this call.
        return this.unclaimableResult(generationId);
      }
      return { ok: true, job: stamped, generation: updated as GenerationDoc, reused: true };
    }

    const existing = await this.jobs.findJobsForGeneration(generationId);

    // Close the concurrent-enqueue race: another caller may have inserted a
    // job after our first findActiveJob() but before this scan. Reuse it rather
    // than creating a second active job for the same generation.
    const racedActive = existing
      .filter((job) => isActiveJobStatus(job.status))
      .sort((a, b) => b.jobSequence - a.jobSequence)[0];
    if (racedActive) {
      const stamped = await this.stampForDispatch(racedActive, authorize);
      if (!stamped) return this.unclaimableResult(generationId);
      const updated = await this.generations.findOneAndUpdate(
        { _id: generationId, status: { $in: ['PENDING', 'FAILED', 'COMPLETED', 'PUBLISHED'] } },
        {
          $set: {
            ...(generation.status === 'COMPLETED' ? { status: 'PENDING' as const } : {}),
            jobId: stamped._id,
            jobState: 'QUEUED',
            jobSequence: stamped.jobSequence,
            queuedAt: stamped.availableAt,
          },
        },
        { returnDocument: 'after' },
      );
      if (!updated) {
        // Reuse path: preserve the pre-existing unclaimableResult behaviour.
        // Never cancel a job that existed before this call.
        return this.unclaimableResult(generationId);
      }
      return { ok: true, job: stamped, generation: updated as GenerationDoc, reused: true };
    }

    const sequence = existing.reduce((max, job) => Math.max(max, job.jobSequence), 0) + 1;
    let job: GenerationJobDoc;
    try {
      job = await this.jobs.ensureJob({
        generationId,
        termId: generation.termId,
        jobSequence: sequence,
        now,
        maxRetries: this.options.maxRetries,
      });
    } catch (error) {
      // The partial unique activeKey index is the final backstop for concurrent
      // enqueue. If another request won, reuse its active job instead of
      // surfacing a duplicate-key error.
      if ((error as { code?: number }).code === 11000) {
        const winner = await this.jobs.findActiveJob(generationId);
        if (winner) {
          const stamped = await this.stampForDispatch(winner, authorize);
          if (!stamped) return this.unclaimableResult(generationId);
          const updated = await this.generations.findOneAndUpdate(
            { _id: generationId, status: { $in: ['PENDING', 'FAILED', 'COMPLETED', 'PUBLISHED'] } },
            {
              $set: {
                ...(generation.status === 'COMPLETED' ? { status: 'PENDING' as const } : {}),
                jobId: stamped._id,
                jobState: 'QUEUED',
                jobSequence: stamped.jobSequence,
                queuedAt: stamped.availableAt,
              },
            },
            { returnDocument: 'after' },
          );
          if (!updated) {
            // Reuse path (existing job): keep the unclaimableResult behaviour;
            // never cancel a job that existed before this call.
            return this.unclaimableResult(generationId);
          }
          return { ok: true, job: stamped, generation: updated as GenerationDoc, reused: true };
        }
      }
      throw error;
    }

    const stamped = await this.stampForDispatch(job, authorize);
    if (!stamped) return this.unclaimableResult(generationId);
    job = stamped;

    // Project the job and make a COMPLETED draft claimable. A FAILED/PENDING
    // generation stays in its current status (both are claimable).
    const updated = await this.generations.findOneAndUpdate(
      {
        _id: generationId,
        status: { $in: ['PENDING', 'FAILED', 'COMPLETED', 'PUBLISHED'] },
      },
      {
        $set: {
          ...(generation.status === 'COMPLETED' ? { status: 'PENDING' as const } : generation.status === 'PUBLISHED' ? { status: 'COMPLETED' as const } : {}),
          jobId: job._id,
          jobState: 'QUEUED',
          jobSequence: job.jobSequence,
          queuedAt: now,
        },
      },
      { returnDocument: 'after' },
    );

    if (!updated) {
      await this.jobs.cancelJob({
        jobId: job._id,
        reason: 'generation_became_unclaimable',
        now,
      });
      return {
        ok: false,
        reason: 'race_lost',
        generation: (await this.generations.findOne({ _id: generationId })) ?? undefined,
      };
    }

    return { ok: true, job, generation: updated as GenerationDoc, reused: false };
  }

  /**
   * Dispatcher crash-recovery hook: a newer job proves the user asked for a
   * regeneration before the status reset was applied.
   */
  async demoteCompletedGeneration(generationId: string, jobId: string): Promise<boolean> {
    const now = this.now();
    const result = await this.generations.findOneAndUpdate(
      { _id: generationId, status: 'COMPLETED' },
      {
        $set: {
          status: 'PENDING',
          jobState: 'QUEUED',
          jobId,
          queuedAt: now,
        },
      },
      { returnDocument: 'after', projection: { _id: 1, status: 1 } },
    );
    return !!result;
  }

  /**
   * Lobby state is only advanced when the transition is legal. A COMPLETED
   * generation does NOT itself complete the lobby: the draft is still being
   * reviewed/published (Java semantics).
   */
  async markLobbyGenerating(lobbyId: string, generationId: string): Promise<boolean> {
    const now = this.now();
    const result = await this.lobbies.findOneAndUpdate(
      { _id: lobbyId, status: { $in: ['OPEN', 'GENERATING'] } },
      { $set: { status: 'GENERATING', generationId, updatedAt: now } },
      { returnDocument: 'after', projection: { _id: 1 } },
    );
    return !!result;
  }

  async completeLobbyForGeneration(generationId: string): Promise<number> {
    const result = await this.lobbies.updateMany(
      { generationId, status: { $ne: 'CANCELLED' } },
      { $set: { status: 'COMPLETED', updatedAt: this.now() } },
    );
    return result.modifiedCount;
  }

  async cancelLobbyForGeneration(generationId: string): Promise<number> {
    const result = await this.lobbies.updateMany(
      { generationId, status: { $ne: 'CANCELLED' } },
      { $set: { status: 'CANCELLED', updatedAt: this.now() } },
    );
    return result.modifiedCount;
  }

  /**
   * Enqueue claimable generations that have no active/terminal delivery job.
   *
   * NOT called from HTTP request paths. It is used by the explicitly opt-in
   * dispatcher process; callers must provide a `since` bound to avoid sweeping
   * historical rows.
   */
  async reconcileQueuedGenerations(params: { since: Date; limit?: number }): Promise<{
    scanned: number;
    enqueued: number;
    skipped: number;
  }> {
    const rows = await this.generations
      .find({
        status: { $in: ['PENDING', 'FAILED'] },
        createdAt: { $gte: params.since },
      })
      .sort({ createdAt: 1 })
      .limit(Math.max(1, params.limit ?? 50))
      .toArray();

    let enqueued = 0;
    let skipped = 0;
    for (const row of rows) {
      const active = await this.jobs.findActiveJob(row._id);
      if (active) {
        skipped++;
        continue;
      }
      const result = await this.enqueue(row._id);
      if (result.ok) enqueued++;
      else skipped++;
    }
    return { scanned: rows.length, enqueued, skipped };
  }

  /** Re-read a generation after a lost conditional projection write. */
  private async unclaimableResult(generationId: string): Promise<EnqueueResult> {
    const current = await this.generations.findOne({ _id: generationId });
    if (!current) return { ok: false, reason: 'not_found' };
    if (current.status === 'PUBLISHED') {
      return { ok: false, reason: 'published', generation: current as GenerationDoc };
    }
    if (current.status === 'GENERATING') {
      return { ok: false, reason: 'generating', generation: current as GenerationDoc };
    }
    return { ok: false, reason: 'race_lost', generation: current as GenerationDoc };
  }

  /** Observe the deterministic id for a generation/job sequence. */
  jobId(generationId: string, sequence: number): string {
    return jobIdFor(generationId, sequence);
  }
}
