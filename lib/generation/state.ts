// ============================================================================
// lib/generation/state.ts
//
// Attempt persistence state machine (pure).
//
// The generation document is the single authority for attempt ownership and
// promotion. Schedule rows are attempt-scoped staging rows: they become visible
// only when the generation document points at their attempt AND records that
// attempt as PERSISTED/COMPLETED.
//
// MongoDB deployment note:
//   The configured deployment is a standalone mongod (no replica set), so
//   multi-document transactions are unavailable. Promotion is therefore a
//   single-document conditional write on generationSessions. Staging inserts
//   are made idempotent and are never treated as the active result until that
//   write succeeds.
// ============================================================================

export type AttemptPersistenceStatus =
  | 'CLAIMED'
  | 'SOLVING'
  | 'PERSISTING'
  | 'PERSISTED'
  | 'COMPLETED'
  | 'FAILED'
  | 'ABANDONED';

export type GenerationJobState =
  | 'QUEUED'
  | 'CLAIMED'
  | 'COMPLETED'
  | 'FAILED'
  | 'DEAD_LETTER'
  | 'CANCELLED';

const PERSISTENCE_TRANSITIONS: Record<
  AttemptPersistenceStatus,
  AttemptPersistenceStatus[]
> = {
  CLAIMED: ['SOLVING', 'FAILED', 'ABANDONED'],
  SOLVING: ['PERSISTING', 'FAILED', 'ABANDONED'],
  PERSISTING: ['PERSISTED', 'FAILED', 'ABANDONED'],
  PERSISTED: ['COMPLETED', 'FAILED', 'ABANDONED'],
  COMPLETED: [],
  FAILED: ['ABANDONED'],
  ABANDONED: [],
};

export function canTransitionPersistence(
  from: AttemptPersistenceStatus,
  to: AttemptPersistenceStatus,
): boolean {
  return PERSISTENCE_TRANSITIONS[from]?.includes(to) ?? false;
}

export function isAttemptTerminal(status: AttemptPersistenceStatus): boolean {
  return status === 'COMPLETED' || status === 'FAILED' || status === 'ABANDONED';
}

/** Statuses in which schedule rows may be written as staging rows. */
export function isWritablePersistenceStatus(
  status: AttemptPersistenceStatus | null | undefined,
): boolean {
  return status === 'PERSISTING' || status === 'PERSISTED';
}

/** Statuses in which the attempt's schedules are safe to read as a draft. */
export function isReadablePersistenceStatus(
  status: AttemptPersistenceStatus | null | undefined,
): boolean {
  return status === 'PERSISTED' || status === 'COMPLETED';
}

export interface ExpiredAttemptSnapshot {
  status: string;
  generationAttemptId?: string | null;
  persistenceStatus?: AttemptPersistenceStatus | null;
  expectedScheduleCount?: number | null;
  persistedScheduleCount?: number | null;
  leaseExpiresAt?: Date | string | null;
}

export type RecoveryAction =
  | 'promote'
  | 'abandon'
  | 'reset_no_schedules'
  | 'already_terminal'
  | 'attempt_replaced'
  | 'race_retry';

/**
 * Decide what recovery should do for an expired attempt.
 *
 * A non-zero schedule count alone is NEVER proof of completeness. Promotion is
 * only allowed when the exact expected count was recorded and the actual count
 * matches it. Everything else is abandoned and its rows remain invisible
 * because generationAttemptId is cleared atomically with the reset.
 */
export function classifyExpiredAttempt(params: {
  snapshot: ExpiredAttemptSnapshot;
  actualScheduleCount: number;
  now: Date;
  expectedAttemptId: string;
  before: Date;
}): RecoveryAction {
  const { snapshot, actualScheduleCount, expectedAttemptId, before } = params;

  if (snapshot.status !== 'GENERATING') return 'already_terminal';
  if (snapshot.generationAttemptId !== expectedAttemptId) return 'attempt_replaced';

  const lease = snapshot.leaseExpiresAt
    ? new Date(snapshot.leaseExpiresAt).getTime()
    : Number.NaN;
  if (!Number.isFinite(lease) || lease >= before.getTime()) return 'race_retry';

  const persistence = snapshot.persistenceStatus ?? null;
  const expected =
    typeof snapshot.expectedScheduleCount === 'number'
      ? snapshot.expectedScheduleCount
      : null;

  if (persistence === 'COMPLETED') return 'already_terminal';

  const fullyPersisted =
    expected !== null &&
    expected > 0 &&
    actualScheduleCount === expected &&
    (persistence === 'PERSISTING' || persistence === 'PERSISTED');

  if (fullyPersisted) return 'promote';

  if (actualScheduleCount === 0) return 'reset_no_schedules';
  return 'abandon';
}

/**
 * Active-attempt read rule.
 *
 * New generations carry an attempt id. A schedule row is readable only when it
 * matches that exact attempt and the attempt reached PERSISTED/COMPLETED.
 * Legacy generations (no attempt id) keep the historical generationId-only
 * behaviour so existing published timetables remain visible.
 */
export function isActiveAttemptSchedule(params: {
  generationAttemptId: string | null | undefined;
  persistenceStatus?: AttemptPersistenceStatus | null;
  generationStatus: string;
  rowAttemptId: string | null | undefined;
}): boolean {
  const current = params.generationAttemptId;
  if (!current) {
    // Legacy, intentionally unscoped. New writes always carry an attempt id.
    return params.rowAttemptId == null;
  }
  if (params.rowAttemptId !== current) return false;
  if (params.persistenceStatus) {
    return isReadablePersistenceStatus(params.persistenceStatus);
  }
  return params.generationStatus === 'COMPLETED' || params.generationStatus === 'PUBLISHED';
}
