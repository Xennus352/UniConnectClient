// ============================================================================
// Generation lifecycle — pure state machine, CAS claim, and persistence design.
//
// Mirrors the Spring Boot TimetableGenerationService lifecycle
// (TimetableGenerationService.java, D:\UniConnect\UniConnectProductionServer):
//
//   PENDING → GENERATING → COMPLETED → PUBLISHED
//   PENDING → GENERATING → FAILED
//   COMPLETED → PUBLISHED (publish demotes prior PUBLISHED → COMPLETED)
//
// Generations in FAILED state may be regenerated (PENDING → GENERATING again).
// PUBLISHED generations may not be regenerated or cancelled.
//
// NO database imports, NO I/O. Pure functions only. Safe to unit test
// without a database.
// ============================================================================

import type { GenerationStatus } from '@/components/shared/api';

// ---------------------------------------------------------------------------
// Legal transitions
// ---------------------------------------------------------------------------

const TRANSITIONS: Record<GenerationStatus, GenerationStatus[]> = {
  PENDING: ['GENERATING'],
  GENERATING: ['COMPLETED', 'FAILED'],
  COMPLETED: ['PUBLISHED'],
  FAILED: ['PENDING'], // regeneration of a failed generation
  PUBLISHED: [], // terminal
};

/** All statuses that permit a claim to enter GENERATING. */
const CLAIMABLE_STATUSES = new Set<GenerationStatus>(['PENDING', 'FAILED']);

/**
 * Validate a status transition. Returns null when the transition is legal,
 * or an error message when it is not.
 */
export function validateTransition(
  from: GenerationStatus,
  to: GenerationStatus,
): string | null {
  const allowed = TRANSITIONS[from];
  if (!allowed) return `Unknown status: ${from}`;
  if (!allowed.includes(to)) {
    return `Illegal transition ${from} → ${to}`;
  }
  return null;
}

/**
 * Whether a generation in `status` may be claimed to start solving
 * (PENDING → GENERATING or FAILED → PENDING → GENERATING).
 */
export function isClaimable(status: GenerationStatus): boolean {
  return CLAIMABLE_STATUSES.has(status);
}

/**
 * Whether `to` is a legal target status from `from` for a claim operation
 * (claim = entering GENERATING).
 */
export function canClaim(status: GenerationStatus): boolean {
  return isClaimable(status);
}

// ---------------------------------------------------------------------------
// Compare-and-set claim abstraction
//
// The Spring service claims a generation by setting status GENERATING inside
// a transaction, so two workers cannot both start solving. MongoDB has no
// multi-document transaction guarantee unless on a replica set; instead we
// use a single-document atomic `findOneAndUpdate` with a status predicate.
//
// This module defines the contract. The Mongo implementation lives in the
// route handler / worker layer and must be verified against a safe test DB.
// ---------------------------------------------------------------------------

export type ClaimResult =
  | { ok: true; claimed: true; attemptId: string }
  | { ok: true; claimed: false; reason: 'already_claimable' | 'not_found' | 'not_claimable' }
  | { ok: false; message: string };

/**
 * Pure contract documentation for the CAS claim. The actual implementation
 * must:
 *
 *   1. Find the generation document by _id.
 *   2. Reject if not found.
 *   3. Reject if status is not PENDING or FAILED.
 *   4. Atomically update status to GENERATING only if current status matches
 *      the expected value (findOneAndUpdate with { status: <expected> }).
 *   5. If the update matched 0 documents, another worker claimed it first —
 *      return claimed: false with reason 'already_claimable'.
 *   6. Assign a unique attemptId (crypto.randomUUID()) and store it on the
 *      generation document (e.g. generationAttemptId field) so all schedule
 *      writes from this worker are attempt-scoped.
 *
 * Never claim twice on the same generation without a reset to FAILED/PENDING.
 */
export function claimContract(status: GenerationStatus): {
  claimable: boolean;
  message: string;
} {
  if (!canClaim(status)) {
    return {
      claimable: false,
      message: `Cannot claim generation in status ${status}; only PENDING or FAILED may be claimed`,
    };
  }
  return { claimable: true, message: 'Claimable' };
}

// ---------------------------------------------------------------------------
// Attempt-scoped persistence
//
// Every successful claim produces a unique attemptId. All ClassSchedule rows
// written during that solve carry generationAttemptId = attemptId. On success,
// the worker promotes the attempt by flipping generation status to COMPLETED
// and marking all attempt-scoped schedules as active. On failure, the worker
// leaves the attempt-scoped rows orphaned; a later successful run writes new
// attempt-scoped rows and the active-read rule ignores older attempts.
//
// Active-read rule: classSchedules are "active" for a generation when
//   generationId === X AND generationAttemptId === currentAttemptId(X)
// where currentAttemptId is read from the generation document after a
// successful claim/complete. Older attempts are never deleted by a new run;
// they are simply invisible to reads that respect the attempt scope.
//
// This avoids destructive delete-before-validate, which the Spring service
// does inside a transaction but Mongo cannot guarantee atomically without a
// replica set.
// ---------------------------------------------------------------------------

export interface AttemptScopedWrite {
  generationId: string;
  generationAttemptId: string;
}

/** Validate that an attempt-scoped write carries both required IDs. */
export function validateAttemptWrite(w: AttemptScopedWrite): string | null {
  if (!w.generationId) return 'generationId is required';
  if (!w.generationAttemptId) return 'generationAttemptId is required';
  return null;
}

// ---------------------------------------------------------------------------
// Safe promotion (idempotent)
//
// Promotion sets generation status to COMPLETED and records finishedAt. It is
// idempotent: promoting an already-COMPLETED generation is a no-op. The
// Mongo implementation must use findOneAndUpdate with { status: GENERATING }
// to avoid double-promotion by two workers.
// ---------------------------------------------------------------------------

export type PromotionResult =
  | { ok: true; promoted: boolean }
  | { ok: false; message: string };

export function promotionContract(
  currentStatus: GenerationStatus,
): { promoted: boolean } | { message: string } {
  if (currentStatus === 'COMPLETED' || currentStatus === 'FAILED') {
    return { promoted: false };
  }
  if (currentStatus !== 'GENERATING') {
    return { message: `Cannot promote from ${currentStatus}; expected GENERATING` };
  }
  return { promoted: true };
}

// ---------------------------------------------------------------------------
// Failure marking
// ---------------------------------------------------------------------------

export type FailureResult =
  | { ok: true; marked: boolean }
  | { ok: false; message: string };

export function failureContract(
  currentStatus: GenerationStatus,
): { marked: boolean } | { message: string } {
  if (currentStatus === 'FAILED') return { marked: false };
  if (currentStatus !== 'GENERATING') {
    return { message: `Cannot fail from ${currentStatus}; expected GENERATING` };
  }
  return { marked: true };
}

// ---------------------------------------------------------------------------
// Publish (COMPLETED → PUBLISHED)
// ---------------------------------------------------------------------------

export type PublishResult =
  | { ok: true; published: boolean }
  | { ok: false; message: string };

export function publishContract(
  currentStatus: GenerationStatus,
): { published: boolean } | { message: string } {
  if (currentStatus === 'PUBLISHED') return { published: false };
  if (currentStatus !== 'COMPLETED') {
    return { message: `Cannot publish from ${currentStatus}; expected COMPLETED` };
  }
  return { published: true };
}
