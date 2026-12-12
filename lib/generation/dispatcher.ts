// ============================================================================
// lib/generation/dispatcher.ts
//
// Durable generation-job dispatcher.
//
// The HTTP routes only enqueue a job; they never solve. This module claims a
// job atomically, drives the GenerationWorker (claim → solve → persist →
// promote), renews the job lease, and settles the job exactly once.
//
// It is dependency-injected and contains no direct MongoDB or Next.js imports,
// so it is safe to unit test and safe to run from the opt-in dispatcher script.
// ============================================================================

import type { SolverInput } from '../timetable/solver.ts';
import type { GenerationJobDoc } from './jobs.ts';
import type { GenerationDoc, LeaseRecoveryResult } from './worker.ts';

// ---------------------------------------------------------------------------
// Narrow ports (structurally satisfied by the Mongo/worker implementations)
// ---------------------------------------------------------------------------

export interface DispatcherJobPort {
  claimNext(params: {
    now?: Date;
    workerId: string;
    leaseMs?: number;
    /** PHASE_2G118 — set only by the automatic background worker. */
    authorizedOnly?: boolean;
  }): Promise<GenerationJobDoc | null>;
  claimSpecificJob(params: {
    jobId: string;
    generationId: string;
    workerId: string;
    leaseMs?: number;
    now?: Date;
  }): Promise<GenerationJobDoc | null>;
  releaseJob(params: {
    jobId: string;
    workerId: string;
    now?: Date;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }>;
  markRunning(params: {
    jobId: string;
    workerId: string;
    generationAttemptId: string;
    now?: Date;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }>;
  renewLease(params: {
    jobId: string;
    workerId: string;
    leaseMs?: number;
    now?: Date;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }>;
  completeJob(params: {
    jobId: string;
    workerId: string;
    generationAttemptId?: string | null;
    now?: Date;
  }): Promise<{ ok: true; idempotent?: boolean } | { ok: false; reason: 'stale_worker' | 'not_found' }>;
  failJob(params: {
    jobId: string;
    workerId: string;
    error: string;
    retryable: boolean;
    now?: Date;
  }): Promise<
    | { ok: true; status: 'RETRY' | 'FAILED' | 'DEAD_LETTER' | 'COMPLETED'; idempotent?: boolean }
    | { ok: false; reason: 'stale_worker' | 'not_found' }
  >;
  listActiveJobs?(limit?: number): Promise<GenerationJobDoc[]>;
  settleJob?(params: {
    jobId: string;
    status: 'COMPLETED' | 'FAILED' | 'CANCELLED';
    reason?: string;
    now?: Date;
  }): Promise<boolean>;
}

export interface DispatcherWorkerPort {
  runGeneration(params: {
    generationId: string;
    termId: string;
    scope: Map<string, Set<string>> | null;
    loadSolverInput: () => Promise<SolverInput>;
    onAttemptClaimed?: (attemptId: string) => void | Promise<void>;
    /** Dispatcher-side telemetry context (job id, enqueue time). */
    telemetryContext?: { jobId?: string | null; enqueuedAt?: Date | string | number | null };
  }): Promise<
    | { ok: true; scheduleCount: number; attemptId: string }
    | { ok: false; reason: string }
  >;
  recoverExpiredLeases(before: Date): Promise<LeaseRecoveryResult[]>;
  cancelGeneration(generationId: string, reason?: string): boolean;
  /**
   * Optional graceful shutdown. When the dispatcher stops, the worker must
   * fence off every attempt it still owns so another dispatcher can pick the
   * work up immediately instead of waiting for the lease to expire.
   */
  shutdown?(graceMs?: number): Promise<{ abandoned: string[] }>;
}

export interface DispatcherDeps {
  jobs: DispatcherJobPort;
  worker: DispatcherWorkerPort;
  loadGeneration: (generationId: string) => Promise<GenerationDoc | null>;
  loadSolverInput: (params: {
    generationId: string;
    termId: string;
    scope: Map<string, Set<string>> | null;
  }) => Promise<SolverInput>;
  parseScope: (value: unknown) => Map<string, Set<string>> | null;
  /**
   * Re-open a COMPLETED draft when a newer job exists (regenerate crash
   * recovery). Return true when the generation is now claimable.
   */
  demoteCompletedGeneration?: (generationId: string, jobId: string) => Promise<boolean>;
  workerId?: string;
  jobLeaseMs?: number;
  heartbeatMs?: number;
  now?: () => Date;
  onEvent?: (event: DispatcherEvent) => void;
  /**
   * When set, the dispatcher will claim only this specific job instead of
   * selecting the oldest PENDING job. Used for scoped generation where the
   * caller wants to ensure a specific job is processed.
   */
  requestedJob?: {
    jobId: string;
    generationId: string;
    expectedScope: Map<string, Set<string>> | null;
  };
  /**
   * PHASE_2G118 — restrict plain (oldest-PENDING) claims to jobs carrying an
   * explicit dispatch authorization marker. Set only by the automatic
   * background worker process. The CLI dispatcher leaves this unset.
   */
  authorizedOnly?: boolean;
}

export interface DispatcherEvent {
  type: string;
  jobId?: string;
  generationId?: string;
  attemptId?: string;
  workerId?: string;
  action?: string;
  reason?: string;
  durationMs?: number;
  retryStatus?: string;
  scheduleCount?: number;
  recovered?: LeaseRecoveryResult[];
  jobsChecked?: number;
  jobsCompleted?: number;
  jobsFailed?: number;
  jobsRequeued?: number;
}

export type DispatchOutcome =
  | { kind: 'idle' }
  | { kind: 'completed'; jobId: string; generationId: string; scheduleCount: number }
  | { kind: 'retry'; jobId: string; generationId: string; reason: string; status: string }
  | { kind: 'failed'; jobId: string; generationId: string; reason: string }
  | { kind: 'skipped'; jobId: string; generationId: string; reason: string };

const DEFAULT_JOB_LEASE_MS = 60_000;
const DEFAULT_HEARTBEAT_MS = 20_000;

/** JSON-lines observer. Never throws into the dispatch path. */
export function defaultDispatcherObserver(event: DispatcherEvent): void {
  try {
    console.info(JSON.stringify({ scope: 'generation-dispatcher', ...event }));
  } catch {
    // Logging must never break a generation.
  }
}

function isTerminalGeneration(status: string): boolean {
  return status === 'COMPLETED' || status === 'PUBLISHED';
}

// A PUBLISHED generation that receives a fresh generation job is a re-solve
// request: the job was enqueued after the generation finished, so it must run
// (the worker claims PUBLISHED generations and atomically captures the
// previous attempt). An older job is the bookkeeping remnant of the run that
// produced the published timetable and is settled as a no-op.
function isFreshResolveJob(job: GenerationJobDoc, generation: GenerationDoc): boolean {
  return generation.status === 'PUBLISHED' && jobIsNewerThanGeneration(job, generation);
}

function isNonRetryableResult(reason: string, generation: GenerationDoc | null): boolean {
  if (!generation || generation.status !== 'FAILED') return false;
  return (
    reason.startsWith('generation_timeout') ||
    reason.startsWith('solve_failed') ||
    reason.startsWith('validation_failed') ||
    reason.startsWith('worker_error')
  );
}

/**
 * Compares two scope maps for equality. Returns true if both are null/undefined
 * or if they have the same keys with the same section ID sets.
 */
function scopesEqual(
  a: Map<string, Set<string>> | null,
  b: Map<string, Set<string>> | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.size !== b.size) return false;
  for (const [key, valA] of a) {
    const valB = b.get(key);
    if (!valB) return false;
    if (valA.size !== valB.size) return false;
    for (const v of valA) {
      if (!valB.has(v)) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// One dispatch turn
// ---------------------------------------------------------------------------

export async function dispatchOnce(deps: DispatcherDeps): Promise<DispatchOutcome> {
  const now = deps.now?.() ?? new Date();
  const workerId = deps.workerId ?? crypto.randomUUID();
  const emit = deps.onEvent ?? defaultDispatcherObserver;
  const jobLeaseMs = deps.jobLeaseMs ?? DEFAULT_JOB_LEASE_MS;
  const heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;

  let job: GenerationJobDoc | null;

  // Scoped claiming: claim a specific job ID with generation ID verification.
  // When requestedJob is set, we do NOT fall back to oldest-PENDING selection.
  if (deps.requestedJob) {
    job = await deps.jobs.claimSpecificJob({
      jobId: deps.requestedJob.jobId,
      generationId: deps.requestedJob.generationId,
      workerId,
      leaseMs: jobLeaseMs,
      now,
    });
    if (!job) {
      return {
        kind: 'failed',
        jobId: deps.requestedJob.jobId,
        generationId: deps.requestedJob.generationId,
        reason: 'job_not_claimable',
      };
    }
  } else {
    job = await deps.jobs.claimNext({ now, workerId, leaseMs: jobLeaseMs, authorizedOnly: deps.authorizedOnly === true });
    if (!job) return { kind: 'idle' };
  }

  emit({
    type: 'job_claimed',
    jobId: job._id,
    generationId: job.generationId,
    workerId,
    retryStatus: job.status,
  });

  let generation = await deps.loadGeneration(job.generationId);
  if (!generation) {
    const fail = await deps.jobs.failJob({
      jobId: job._id,
      workerId,
      error: 'generation_not_found',
      retryable: false,
      now,
    });
    return {
      kind: 'failed',
      jobId: job._id,
      generationId: job.generationId,
      reason: fail.ok ? 'generation_not_found' : `fail_rejected:${fail.reason}`,
    };
  }

  // Scope verification: when a specific job was requested, verify the
  // generation's scope matches the expected scope. This prevents claiming
  // a job for a different generation/scope than intended.
  if (deps.requestedJob && deps.requestedJob.expectedScope !== undefined) {
    const generationScope = deps.parseScope(generation.scope ?? generation.scopeJson);
    if (!scopesEqual(generationScope, deps.requestedJob.expectedScope)) {
      // Release the job back to PENDING so it can be claimed by the correct
      // dispatcher invocation.
      await deps.jobs.releaseJob({
        jobId: job._id,
        workerId,
        now,
      });
      return {
        kind: 'failed',
        jobId: job._id,
        generationId: job.generationId,
        reason: 'scope_mismatch',
      };
    }
  }

  // A worker already finished this draft. Only a job created *after* the draft
  // finished can be a genuine regeneration request; an older job is the
  // bookkeeping remnant of the run that produced the draft and must never
  // re-open it.
  if (
    generation.status === 'COMPLETED' &&
    deps.demoteCompletedGeneration &&
    jobIsNewerThanGeneration(job, generation)
  ) {
    await deps.demoteCompletedGeneration(job.generationId, job._id);
    // Always re-read: another dispatcher may have won the demotion, published
    // the draft, or started a new attempt while we were writing.
    generation = await deps.loadGeneration(job.generationId);
  }

  if (!generation) {
    await deps.jobs.failJob({
      jobId: job._id,
      workerId,
      error: 'generation_disappeared',
      retryable: false,
      now,
    });
    return {
      kind: 'failed',
      jobId: job._id,
      generationId: job.generationId,
      reason: 'generation_disappeared',
    };
  }

  if (isTerminalGeneration(generation.status)) {
    if (isFreshResolveJob(job, generation)) {
      // Fall through to the worker claim path: the job runs against the live
      // published timetable and replaces it atomically at completion.
    } else {
      const completed = await deps.jobs.completeJob({
        jobId: job._id,
        workerId,
        generationAttemptId: generation.generationAttemptId ?? null,
        now,
      });
      if (completed.ok) {
        return {
          kind: 'completed',
          jobId: job._id,
          generationId: job.generationId,
          scheduleCount: generation.persistedScheduleCount ?? 0,
        };
      }
      return {
        kind: 'failed',
        jobId: job._id,
        generationId: job.generationId,
        reason: `complete_rejected:${completed.reason}`,
      };
    }
  }

  // Another worker owns a live generation lease. Do not touch it; retry later.
  if (
    generation.status === 'GENERATING' &&
    generation.leaseExpiresAt &&
    new Date(generation.leaseExpiresAt).getTime() > now.getTime()
  ) {
    const fail = await deps.jobs.failJob({
      jobId: job._id,
      workerId,
      error: 'generation_lease_live',
      retryable: true,
      now,
    });
    return {
      kind: 'retry',
      jobId: job._id,
      generationId: job.generationId,
      reason: 'generation_lease_live',
      status: fail.ok ? fail.status : 'unknown',
    };
  }

  const scope = deps.parseScope(generation.scope ?? generation.scopeJson);

  const startedAt = Date.now();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  try {
    heartbeat = setInterval(() => {
      void deps.jobs
        .renewLease({ jobId: job._id, workerId, leaseMs: jobLeaseMs, now: new Date() })
        .then((renewed) => {
          if (!renewed.ok) {
            deps.worker.cancelGeneration(job.generationId, 'job_lease_lost');
          }
        })
        .catch(() => {
          deps.worker.cancelGeneration(job.generationId, 'job_lease_lost');
        });
    }, heartbeatMs);
    heartbeat.unref?.();

    const result = await deps.worker.runGeneration({
      generationId: job.generationId,
      termId: generation.termId,
      scope,
      loadSolverInput: () =>
        deps.loadSolverInput({
          generationId: job.generationId,
          termId: generation.termId,
          scope,
        }),
      onAttemptClaimed: async (attemptId) => {
        const marked = await deps.jobs.markRunning({
          jobId: job._id,
          workerId,
          generationAttemptId: attemptId,
          now: new Date(),
        });
        if (!marked.ok) {
          throw new Error(`job_mark_running_failed:${marked.reason}`);
        }
        emit({
          type: 'attempt_started',
          jobId: job._id,
          generationId: job.generationId,
          attemptId,
          workerId,
        });
      },
      telemetryContext: {
        jobId: job._id,
        enqueuedAt: job.availableAt ?? null,
      },
    });

    const durationMs = Date.now() - startedAt;
    const latest = await deps.loadGeneration(job.generationId);

    if (result.ok) {
      const completed = await deps.jobs.completeJob({
        jobId: job._id,
        workerId,
        generationAttemptId: result.attemptId,
        now: new Date(),
      });
      emit({
        type: 'generation_completed',
        jobId: job._id,
        generationId: job.generationId,
        attemptId: result.attemptId,
        scheduleCount: result.scheduleCount,
        durationMs,
        reason: completed.ok ? undefined : `job_complete_rejected:${completed.reason}`,
      });
      return {
        kind: 'completed',
        jobId: job._id,
        generationId: job.generationId,
        scheduleCount: result.scheduleCount,
      };
    }

    // If the worker reached a terminal generation state, the job's work is done
    // even when the result carries a failure reason (e.g. a stale worker that
    // lost the race to another worker which completed it).
    if (latest && isTerminalGeneration(latest.status)) {
      await deps.jobs.completeJob({
        jobId: job._id,
        workerId,
        generationAttemptId: latest.generationAttemptId ?? null,
        now: new Date(),
      });
      emit({
        type: 'generation_terminal_elsewhere',
        jobId: job._id,
        generationId: job.generationId,
        reason: result.reason,
        durationMs,
      });
      return {
        kind: 'completed',
        jobId: job._id,
        generationId: job.generationId,
        scheduleCount: latest.persistedScheduleCount ?? 0,
      };
    }

    const retryable = !isNonRetryableResult(result.reason, latest);
    const failed = await deps.jobs.failJob({
      jobId: job._id,
      workerId,
      error: result.reason,
      retryable,
      now: new Date(),
    });
    const status = failed.ok ? failed.status : 'unknown';
    emit({
      type: retryable ? 'generation_retry' : 'generation_failed',
      jobId: job._id,
      generationId: job.generationId,
      reason: result.reason,
      durationMs,
      retryStatus: status,
    });
    if (!failed.ok) {
      return {
        kind: 'failed',
        jobId: job._id,
        generationId: job.generationId,
        reason: `fail_rejected:${failed.reason}`,
      };
    }
    return retryable
      ? {
          kind: 'retry',
          jobId: job._id,
          generationId: job.generationId,
          reason: result.reason,
          status,
        }
      : {
          kind: 'failed',
          jobId: job._id,
          generationId: job.generationId,
          reason: result.reason,
        };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failed = await deps.jobs
      .failJob({
        jobId: job._id,
        workerId,
        error: `dispatcher_error:${message}`,
        retryable: true,
        now: new Date(),
      })
      .catch(() => null);
    emit({
      type: 'dispatcher_error',
      jobId: job._id,
      generationId: job.generationId,
      reason: message,
      retryStatus: failed?.ok ? failed.status : 'unknown',
    });
    return {
      kind: 'retry',
      jobId: job._id,
      generationId: job.generationId,
      reason: `dispatcher_error:${message}`,
      status: failed?.ok ? failed.status : 'unknown',
    };
  } finally {
    if (heartbeat) clearInterval(heartbeat);
  }
}

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

export interface ReconcileResult {
  checked: number;
  completedJobs: number;
  failedJobs: number;
  requeued: number;
}

/**
 * Settle jobs whose generation already reached a terminal state. This is the
 * recovery half of the job-first outbox: the generation document stays the
 * authority; a job is never allowed to re-run a PUBLISHED/COMPLETED draft.
 */
export async function reconcileJobs(deps: DispatcherDeps): Promise<ReconcileResult> {
  const result: ReconcileResult = {
    checked: 0,
    completedJobs: 0,
    failedJobs: 0,
    requeued: 0,
  };
  if (!deps.jobs.listActiveJobs) return result;

  const jobs = await deps.jobs.listActiveJobs(200);
  for (const job of jobs) {
    result.checked++;
    let generation = await deps.loadGeneration(job.generationId);
    if (!generation) {
      const settled = deps.jobs.settleJob
        ? await deps.jobs.settleJob({
            jobId: job._id,
            status: 'FAILED',
            reason: 'generation_not_found',
          })
        : false;
      if (settled) result.failedJobs++;
      continue;
    }

    // A COMPLETED generation with a newer active job is a regenerate request
    // that crashed between job creation/claim and the status reset. Re-open the
    // draft so the job can run. A job older than finishedAt is simply the
    // bookkeeping remnant of a run that already promoted.
    if (
      generation.status === 'COMPLETED' &&
      deps.demoteCompletedGeneration &&
      jobIsNewerThanGeneration(job, generation)
    ) {
      const demoted = await deps.demoteCompletedGeneration(job.generationId, job._id);
      if (demoted) {
        result.requeued++;
        continue;
      }

      // The demotion lost a race. Re-read before deciding the job is a
      // remnant: another dispatcher may have already made the generation
      // claimable or started running it.
      const afterDemote = await deps.loadGeneration(job.generationId);
      if (afterDemote && !isTerminalGeneration(afterDemote.status)) {
        continue;
      }
      if (!afterDemote) {
        const settled = deps.jobs.settleJob
          ? await deps.jobs.settleJob({
              jobId: job._id,
              status: 'FAILED',
              reason: 'generation_not_found',
            })
          : false;
        if (settled) result.failedJobs++;
        continue;
      }
      generation = afterDemote;
    }

    if (isTerminalGeneration(generation.status)) {
      if (isFreshResolveJob(job, generation)) {
        // Fresh re-solve request for a published timetable: leave the job
        // active — the dispatcher will claim it and the worker replaces the
        // published schedules atomically at completion.
        continue;
      }
      const settled = deps.jobs.settleJob
        ? await deps.jobs.settleJob({
            jobId: job._id,
            status: 'COMPLETED',
            reason: 'generation_already_terminal',
          })
        : false;
      if (settled) result.completedJobs++;
      continue;
    }
  }
  return result;
}

function jobIsNewerThanGeneration(job: GenerationJobDoc, generation: GenerationDoc): boolean {
  const finished = generation.finishedAt ? new Date(generation.finishedAt).getTime() : 0;
  const created = job.createdAt ? new Date(job.createdAt).getTime() : 0;
  return created > finished;
}

// ---------------------------------------------------------------------------
// Loop
// ---------------------------------------------------------------------------

export interface DispatcherLoopOptions {
  pollMs?: number;
  maxIterations?: number;
  recoverLeases?: boolean;
  /** How often to settle active jobs whose generation already finished. */
  reconcileEveryMs?: number;
  shouldStop?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  /** Grace period handed to the worker when the loop stops. */
  shutdownGraceMs?: number;
}

export interface DispatcherLoopResult {
  processed: number;
  iterations: number;
  stopped: boolean;
  recovered: LeaseRecoveryResult[];
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    // Deliberately ref'ed: a managed dispatcher must not silently exit just
    // because it has no job and no other handle keeps the event loop alive.
    setTimeout(resolve, ms);
  });

export async function runDispatcherLoop(
  deps: DispatcherDeps,
  options: DispatcherLoopOptions = {},
): Promise<DispatcherLoopResult> {
  const pollMs = options.pollMs ?? 2_000;
  const maxIterations = options.maxIterations ?? Number.POSITIVE_INFINITY;
  const reconcileEveryMs = options.reconcileEveryMs ?? 30_000;
  const sleep = options.sleep ?? defaultSleep;
  const emit = deps.onEvent ?? defaultDispatcherObserver;

  const summary: DispatcherLoopResult = {
    processed: 0,
    iterations: 0,
    stopped: false,
    recovered: [],
  };
  // A scoped (explicit-job) invocation must not perform global reconciliation
  // or lease recovery, because those mutate unrelated jobs/generations.
  const scoped = Boolean(deps.requestedJob);
  let lastReconcileAt = 0;

  while (summary.iterations < maxIterations) {
    if (options.shouldStop?.()) {
      summary.stopped = true;
      break;
    }
    summary.iterations++;
    // Settle orphaned jobs before claiming new work. In particular, a job that
    // predates a COMPLETED draft must be closed, not mistaken for a new
    // regeneration request.
    if (!scoped && Date.now() - lastReconcileAt >= reconcileEveryMs) {
      lastReconcileAt = Date.now();
      try {
        const reconciled = await reconcileJobs(deps);
        if (reconciled.checked > 0) {
          emit({
            type: 'jobs_reconciled',
            jobsChecked: reconciled.checked,
            jobsCompleted: reconciled.completedJobs,
            jobsFailed: reconciled.failedJobs,
            jobsRequeued: reconciled.requeued,
          });
        }
      } catch (error) {
        emit({
          type: 'job_reconciliation_error',
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (!scoped && options.recoverLeases !== false) {
      try {
        const recovered = await deps.worker.recoverExpiredLeases(deps.now?.() ?? new Date());
        if (recovered.length > 0) {
          summary.recovered.push(...recovered);
          emit({ type: 'leases_recovered', recovered });
        }
      } catch (error) {
        emit({
          type: 'lease_recovery_error',
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }

    let outcome: DispatchOutcome;
    try {
      outcome = await dispatchOnce(deps);
    } catch (error) {
      emit({
        type: 'dispatcher_loop_error',
        reason: error instanceof Error ? error.message : String(error),
      });
      if (summary.iterations < maxIterations) await sleep(pollMs);
      continue;
    }
    if (outcome.kind !== 'idle') summary.processed++;
    if (outcome.kind === 'idle' && summary.iterations < maxIterations) {
      await sleep(pollMs);
    }
  }

  // Safe release: when the dispatcher stops (SIGINT/SIGTERM or an iteration
  // budget), every attempt this worker still owns must be fenced off so a
  // different dispatcher can claim the job straight away instead of waiting
  // for the lease to expire.
  if (deps.worker.shutdown) {
    try {
      const shutdown = await deps.worker.shutdown(options.shutdownGraceMs ?? 5_000);
      if (shutdown.abandoned.length > 0) {
        emit({
          type: 'worker_shutdown',
          action: 'abandoned_attempts',
          reason: `abandoned ${shutdown.abandoned.length} in-flight attempt(s)`,
        });
      }
    } catch (error) {
      emit({
        type: 'worker_shutdown_error',
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return summary;
}
