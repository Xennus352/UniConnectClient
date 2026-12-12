// ============================================================================
// lib/generation/jobs.ts
//
// Durable generation job (outbox) shapes and pure helpers.
//
// Generation execution is no longer fire-and-forget inside an HTTP request.
// A job document survives process restarts. Claim/renew/complete/fail are all
// conditional single-document writes.
//
// MongoDB is standalone, so the generation transition and job insert cannot be
// one multi-document transaction. The coordinator uses a job-first outbox with
// a deterministic job id plus a reconciliation pass; see lifecycle-coordinator.
// ============================================================================

export type GenerationJobStatus =
  | 'PENDING'
  | 'RETRY'
  | 'CLAIMED'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'DEAD_LETTER'
  | 'CANCELLED';

/**
 * PHASE_2G118 — explicit dispatch authorization marker.
 *
 * A job is claimable by the AUTOMATIC background worker only while its
 * `dispatch.state` is 'AUTHORIZED' (stamped atomically by a new, explicit,
 * authenticated user Generate action) or 'CLAIMED' (reserved by a worker;
 * expired-lease steal recovery). Historical jobs carry no `dispatch` and are
 * therefore invisible to the background worker forever.
 *
 * The CLI dispatcher (`scripts/generation-dispatcher.ts`) intentionally ignores
 * this marker; it is an operator-driven tool and works as before.
 */
export interface GenerationJobDispatch {
  state: 'AUTHORIZED' | 'CLAIMED' | 'CONSUMED';
  /** ISO timestamp of the authoritative user Generate action. */
  requestedAt: Date | string;
  /** User id (users._id) of the authenticated actor. */
  requestedBy: string;
  /** Origin of the authorization, e.g. 'ui_generate'. */
  source: string;
  /** Random id scoping one explicit Generate action (idempotent reuse). */
  requestId: string;
}

export interface GenerationJobDoc {
  _id: string;
  generationId: string;
  termId: string;
  jobSequence: number;
  /**
   * Materialized active-job discriminator. Present only while the job is
   * PENDING/RETRY/CLAIMED/RUNNING; removed on every terminal transition. The
   * partial unique index on this field prevents two active jobs for one
   * generation even when concurrent enqueues choose different sequences.
   */
  activeKey?: string | null;
  /** PHASE_2G118 — dispatch authorization marker (absent on legacy jobs). */
  dispatch?: GenerationJobDispatch | null;
  status: GenerationJobStatus;
  createdAt: Date | string;
  updatedAt: Date | string;
  availableAt: Date | string;
  claimedAt: Date | string | null;
  leaseExpiresAt: Date | string | null;
  workerId: string | null;
  generationAttemptId: string | null;
  retryCount: number;
  maxRetries: number;
  lastError: string | null;
  completedAt: Date | string | null;
}

export const DEFAULT_MAX_JOB_RETRIES = 3;
export const DEFAULT_JOB_LEASE_MS = 60_000;
export const DEFAULT_JOB_BACKOFF_MS = 5_000;

export function jobIdFor(generationId: string, jobSequence: number): string {
  return `${generationId}:${jobSequence}`;
}

export function isTerminalJobStatus(status: GenerationJobStatus): boolean {
  return (
    status === 'COMPLETED' ||
    status === 'FAILED' ||
    status === 'DEAD_LETTER' ||
    status === 'CANCELLED'
  );
}

export function isActiveJobStatus(status: GenerationJobStatus): boolean {
  return (
    status === 'PENDING' ||
    status === 'RETRY' ||
    status === 'CLAIMED' ||
    status === 'RUNNING'
  );
}

export function nextRetryDelayMs(retryCount: number, base = DEFAULT_JOB_BACKOFF_MS): number {
  const exponent = Math.max(0, Math.min(retryCount, 6));
  return base * 2 ** exponent;
}

export function truncateJobError(error: string): string {
  return error.length > 2000 ? error.slice(0, 2000) : error;
}
