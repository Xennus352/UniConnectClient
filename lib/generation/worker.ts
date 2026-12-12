// ============================================================================
// Generation worker — durable, attempt-fenced execution entry point.
//
// Semantics mirrored from the Spring Boot TimetableGenerationService:
//   • atomic claim via conditional findOneAndUpdate (PENDING/FAILED/PUBLISHED → GENERATING)
//   • lease with expiry (leaseExpiresAt)
//   • attempt-fenced persistence and completion
//   • explicit persistence state machine (CLAIMED → SOLVING → PERSISTING →
//     PERSISTED → COMPLETED / FAILED / ABANDONED)
//   • expired-lease recovery that never promotes an incomplete attempt
//   • bounded graceful shutdown
//
// The configured MongoDB deployment is standalone (no replica set), so this
// worker uses an attempt-scoped staging + single-document promotion protocol
// rather than multi-document transactions. See mongo-repository.ts.
//
// NO database imports here. All persistence goes through PersistencePort.
// ============================================================================

import type {
  GenerationStatus,
  ScheduleStatus,
  ScheduleType,
  MeetingType,
} from '../../components/shared/api';
import type {
  SolverInput,
  SolverConfig,
  SolverResult,
  PlacedSchedule,
} from '../timetable/solver.ts';
import { validateAssignmentsForGeneration } from './assignment-validation.ts';
import {
  generateCryptoSeed,
  isValidSeed,
  deriveLegacySeedFromId,
} from './seed.ts';
import {
  classifyExpiredAttempt,
  canTransitionPersistence,
  type AttemptPersistenceStatus,
  type GenerationJobState,
} from './state.ts';
import { computeResultHash } from './result-hash.ts';
import {
  AttemptTelemetry,
  type AttemptTelemetryStore,
  type TelemetryContext,
} from './attempt-telemetry.ts';
import {
  buildScheduleIntegrityContext,
  validateScheduleIntegrity,
  formatIntegrityIssues,
} from './schedule-integrity.ts';
import {
  computeConfigFingerprintV1,
  computeInputFingerprintV1,
  type SemesterScopeEntry,
} from './fingerprints.ts';
import {
  evaluateNoveltyGate,
  mapGateReasonToApiError,
  PRODUCTION_NOVELTY_THRESHOLD_PERCENT,
  type ComparableHistorySnapshot,
  type NoveltyApiErrorCode,
} from './novelty-gate.ts';
import type { NoveltyReservationPort } from './novelty-reservation.ts';
import { classifyFailureCode } from './failure-diagnostics.ts';

// ---------------------------------------------------------------------------
// Domain shapes (route/worker-scoped, mirror Spring entity graph)
// ---------------------------------------------------------------------------

export interface GenerationDoc {
  _id: string;
  termId: string;
  generatedByStaffId: string | null;
  generatedByRole: 'hod' | 'admin' | null;
  status: GenerationStatus;
  /** Unsigned 32-bit cryptographically secure seed persisted on the generation. */
  randomSeed?: number | null;
  /** PHASE 29 — canonical structural identity & comparability fingerprints. */
  structuralIdentity?: string | null;
  configFingerprint?: string | null;
  inputFingerprint?: string | null;
  noveltyErrorCode?: NoveltyApiErrorCode | null;
  generationAttemptId: string | null;
  leaseExpiresAt: Date | null;
  startedAt?: Date | string | null;
  finishedAt?: Date | string | null;
  publishedAt?: Date | string | null;
  createdAt?: Date | string;
  failureReport?: string | null;

  // Attempt persistence state (Phase 2G.32)
  persistenceStatus?: AttemptPersistenceStatus | null;
  expectedScheduleCount?: number | null;
  persistedScheduleCount?: number | null;
  persistenceStartedAt?: Date | string | null;
  persistenceCompletedAt?: Date | string | null;
  resultHash?: string | null;
  /**
   * Integrity attestation. Set by beginPersistence, which the worker only
   * calls after the independent pre-persist schedule-integrity gate. Lease
   * recovery refuses to promote an attempt without this marker, so a legacy
   * or pre-fix attempt can never be promoted without having passed the gate.
   */
  integrityVersion?: number | null;
  lastError?: string | null;
  /** PHASE 32 (P31-B2) — persisted at beginPersistence for fenced lease recovery. */
  noveltyEnforced?: boolean | null;
  noveltyReservationId?: string | null;
  attemptStartedAt?: Date | string | null;
  abandonedAt?: Date | string | null;
  lastAbandonedAttemptId?: string | null;

  // Durable job projection (the generationJobs collection is authoritative)
  jobState?: GenerationJobState | null;
  jobSequence?: number | null;
  jobId?: string | null;
  queuedAt?: Date | string | null;

  /** Persisted generation scope (new object shape). */
  scope?: Record<string, string[] | null> | null;
  /** Legacy Java-generated JSON string. */
  scopeJson?: string | null;
  /**
   * In-place re-solve of a PUBLISHED timetable: captured atomically at claim.
   * While the re-solve runs the generation is GENERATING, but published views
   * keep serving this previous attempt; at promotion the generation flips back
   * to PUBLISHED on the new attempt. At failure/abandon it is restored to
   * PUBLISHED with the previous attempt and nothing is lost.
   */
  republishPreviousAttemptId?: string | null;
  republishPreviousPublishedAt?: Date | string | null;

  // Draft editing marker. When a user edits a COMPLETED draft, the exact
  // expected-count/result-hash identity no longer describes the draft; publish
  // then revalidates every row structurally instead of trusting the hash.
  draftEditedAt?: Date | string | null;
  draftEditedByStaffId?: string | null;
  editedAfterPersistence?: boolean | null;
  /** Monotonic draft revision. Publish promotion is fenced on this value. */
  draftRevision?: number | null;
  /**
   * Generation-level mutation lease. Acquiring it increments `mutationFence`
   * and (for EDIT) `draftRevision` in the same conditional write.
   */
  mutationLeaseOwner?: string | null;
  mutationLeaseKind?: 'EDIT' | 'PUBLISH' | 'DELETE' | null;
  mutationLeaseExpiresAt?: Date | string | null;
  mutationLeaseAcquiredAt?: Date | string | null;
  mutationFence?: number | null;
  lastPersistedAt?: Date | string | null;
}

export interface AttemptScopedScheduleRow {
  _id: string;
  generationId: string;
  generationAttemptId: string;
  termId?: string;
  teachingAssignmentId: string | null;
  teachingGroupId: string | null;
  dayOfWeek: number;
  startSlotId: string;
  endSlotId: string;
  startPeriodNo: number;
  endPeriodNo: number;
  scheduleStatus: ScheduleStatus;
  scheduleType: ScheduleType;
  meetingType: MeetingType | null;
  /** Optional: set by the room allocator (lib/generation/room-allocation.ts). */
  roomId?: string | null;
  roomNumber?: string | null;
  roomType?: 'CLASS' | 'LAB' | 'PRACTICAL_LAB' | 'LANGUAGE_LAB' | 'THEATRE' | null;
  building?: 'MAIN' | 'NEW' | null;
  roomFloor?: number | null;
  roomCapacity?: number | null;
  cohortSize?: number | null;
  capacityStatus?: 'KNOWN' | 'UNKNOWN' | null;
  courseCode: string;
  courseName: string;
  staffName: string;
  staffIds: string[];
  sectionName: string;
  sectionIds: string[];
  semesterId: string | null;
  semesterNo: number | null;
  /**
   * Elective block this row belongs to, or null for required/combined courses.
   * Alternatives of one block are scheduled in the same window (a student
   * takes exactly one of them) and therefore share one physical room.
   */
  electiveGroup?: string | null;
  createdAt: Date | string;
}

export interface LeaseRecoveryResult {
  generationId: string;
  attemptId: string | null;
  action:
    | 'promoted'
    | 'reset'
    | 'abandoned'
    | 'already_terminal'
    | 'attempt_replaced'
    | 'race_retry';
  expectedScheduleCount?: number | null;
  persistedScheduleCount?: number;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Injective persistence port
// ---------------------------------------------------------------------------

export interface PersistencePort {
  /** Atomically claim a generation for solving. */
  claimGeneration(params: {
    generationId: string;
    expectedStatuses: GenerationStatus[];
    attemptId: string;
    leaseExpiresAt: Date;
  }): Promise<
    | { ok: true; doc: GenerationDoc }
    | { ok: false; reason: 'not_found' | 'not_claimable' | 'already_claimed' }
  >;

  /** CLAIMED → SOLVING. Fenced on attempt + valid lease. */
  markSolving(params: {
    generationId: string;
    attemptId: string;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }>;

  /**
   * SOLVING → PERSISTING. Records the immutable result identity and expected
   * row count. This is a real conditional write on the generation document.
   */
  beginPersistence(params: {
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
  >;

  /**
   * Persist a batch of attempt-scoped staging rows. The implementation must:
   *   1. perform a conditional fence WRITE on the generation document;
   *   2. only then upsert idempotent attempt-scoped rows.
   * A stale worker must receive `stale_worker` and insert nothing.
   */
  insertSchedules(
    schedules: AttemptScopedScheduleRow[],
    options?: { leaseExpiresAt?: Date },
  ): Promise<
    | { ok: true; inserted: number }
    | { ok: false; reason: 'stale_worker' | 'not_found' }
  >;

  /** Read the attempt-scoped staging rows exactly as persisted. */
  readAttemptSchedules(
    generationId: string,
    attemptId: string,
  ): Promise<AttemptScopedScheduleRow[]>;

  /**
   * Delete the attempt-scoped staging rows. Used when post-staging integrity
   * validation fails so an invalid attempt can never look like a successful
   * draft (and can never be promoted by lease recovery).
   */
  discardAttemptSchedules(generationId: string, attemptId: string): Promise<number>;

  /** PERSISTING/PERSISTED → COMPLETED. Atomic promotion. */
  completeGeneration(params: {
    generationId: string;
    attemptId: string;
    expectedScheduleCount: number;
    resultHash: string;
    finishedAt: Date;
    /** PHASE 29 — optional novelty metadata persisted atomically at promotion. */
    structuralIdentity?: string | null;
    configFingerprint?: string | null;
    inputFingerprint?: string | null;
    /**
     * Optional independent validator run against the exact staged rows inside
     * the promotion fence. Returning a non-empty list blocks promotion.
     */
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
  >;

  /** Fenced failure marking. */
  failGeneration(params: {
    generationId: string;
    attemptId: string;
    failureReport: string;
    finishedAt: Date;
    noveltyErrorCode?: string | null;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }>;

  /** Heartbeat: extend the lease for the current attempt. */
  renewLease(params: {
    generationId: string;
    attemptId: string;
    leaseExpiresAt: Date;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }>;

  /**
   * Recover expired leases. Returns an explicit action per attempt. Incomplete
   * attempts are abandoned; complete-but-unpromoted attempts are promoted.
   */
  recoverExpiredLeases(params: { before: Date }): Promise<LeaseRecoveryResult[]>;

  /** Release this attempt and make the generation claimable again. */
  abandonAttempt(params: {
    generationId: string;
    attemptId: string;
    reason: string;
    now: Date;
  }): Promise<{ ok: true } | { ok: false; reason: 'stale_worker' | 'not_found' }>;

  /** Load a generation by ID. */
  getGeneration(generationId: string): Promise<GenerationDoc | null>;

  /**
   * Atomically assign a one-time randomSeed ONLY if the generation does not
   * already have one. Never overwrites an existing persisted seed.
   */
  ensureGenerationSeed?(generationId: string, candidateSeed: number): Promise<number | null>;
}

// ---------------------------------------------------------------------------
// Solver runner (injectable for tests)
// ---------------------------------------------------------------------------

export interface SolverRunner {
  run(input: SolverInput, config: SolverConfig): Promise<SolverResult>;
}

// ---------------------------------------------------------------------------
// Worker configuration
// ---------------------------------------------------------------------------

export interface WorkerConfig {
  leaseMs?: number;
  heartbeatMs?: number;
  maxSolveAttempts?: number;
  maxNodesPerAttempt?: number;
  maxElectiveCombinationAttempts?: number;
  generationMaxTimeMs?: number;
  semesterMaxTimeMs?: number;
  persistenceBatchSize?: number;
  /** Called after the atomic claim succeeds, before solving starts. */
  onAttemptClaimed?: (
    generationId: string,
    attemptId: string,
  ) => void | Promise<void>;
  onEvent?: (generationId: string, event: string, payload: unknown) => void;
  /**
   * Optional room allocation hook, applied to the mapped attempt-scoped rows
   * BEFORE result hashing and persistence. Absent → rows are persisted
   * without room fields (legacy behavior, used by pure unit tests). When
   * configured, every COURSE row MUST come back with a `roomId` or raise —
   * a row without a room is a persistence-level defect for live dispatchers.
   */
  allocateRooms?: (
    rows: AttemptScopedScheduleRow[],
    generationId: string,
  ) => Promise<{ rows: AttemptScopedScheduleRow[]; report: unknown }>;
  /**
   * Optional hook returning how many combined lectures may run in the same
   * (day, period) — physically, the number of active theatres. The worker
   * forwards it to the solver so the solver never schedules more combined
   * lectures than there are theatres (the room allocator would otherwise fail
   * the whole generation after a successful solve).
   *
   * Absent → unlimited (the pure solver's default).
   */
  loadTheatreCapacity?: () => Promise<number>;
  /**
   * Optional read-only hook returning the maximum number of LAB sessions that
   * may run in the same (day, period) — physically, the number of active LAB
   * rooms. Forwarded to the solver so it never schedules more concurrent LAB
   * sessions than there are laboratory rooms.
   *
   * Absent → unlimited (the pure solver's default).
   */
  loadLabCapacity?: () => Promise<number>;
  /**
   * Optional read-only hook loading reference schedules (published baseline
   * and/or recent completed drafts for the same term) for soft structural
   * novelty scoring among valid multi-start candidates.
   */
  loadReferenceSchedules?: (termId: string, excludeGenerationId: string) => Promise<PlacedSchedule[][]>;
  /**
   * PHASE 29 — Strict production novelty enforcement configuration.
   * When `enforceNovelty` is true, the worker computes configuration/input
   * fingerprints, loads complete deduplicated comparable history, runs the
   * bounded 16-attempt history-aware solver, enforces the fail-closed 8-step
   * gate, and reserves/commits uniqueness atomically before/at promotion.
   */
  enforceNovelty?: boolean;
  noveltyThresholdPercent?: number;
  noveltyMaxAttempts?: number;
  resolveConfigMeta?: (
    termId: string,
  ) => Promise<{ academicYear: number | string | null; examTypeId: string | null }>;
  loadComparableHistory?: (params: {
    termId: string;
    excludeGenerationId: string;
    configFingerprint: string;
    inputFingerprint: string;
    expectedLegacyUniverse?: string | null;
  }) => Promise<ComparableHistorySnapshot>;
  noveltyReservationStore?: NoveltyReservationPort;
  /**
   * PHASE 32 (P31-B1) — Optional read-only readiness check verifying required
   * novelty MongoDB indexes exist and are compatible before accepting/persisting.
   */
  verifyNoveltyReadiness?: () => Promise<{ ok: boolean; reason?: string }>;
  /**
   * Optional attempt telemetry store. When configured, the worker persists one
   * bounded telemetry record per attempt after the result is finalized. When
   * absent, telemetry is skipped entirely. Telemetry failures never alter the
   * attempt's outcome.
   */
  telemetryStore?: AttemptTelemetryStore | null;
}

const DEFAULT_WORKER_CONFIG: Required<
  Omit<
    WorkerConfig,
    | 'onEvent'
    | 'onAttemptClaimed'
    | 'allocateRooms'
    | 'loadTheatreCapacity'
    | 'loadLabCapacity'
    | 'loadReferenceSchedules'
    | 'resolveConfigMeta'
    | 'loadComparableHistory'
    | 'noveltyReservationStore'
    | 'verifyNoveltyReadiness'
    | 'telemetryStore'
  >
> & {
  onEvent: WorkerConfig['onEvent'];
  onAttemptClaimed: WorkerConfig['onAttemptClaimed'];
  allocateRooms: WorkerConfig['allocateRooms'];
  loadTheatreCapacity: WorkerConfig['loadTheatreCapacity'];
  loadLabCapacity: WorkerConfig['loadLabCapacity'];
  loadReferenceSchedules: WorkerConfig['loadReferenceSchedules'];
  resolveConfigMeta: WorkerConfig['resolveConfigMeta'];
  loadComparableHistory: WorkerConfig['loadComparableHistory'];
  noveltyReservationStore: WorkerConfig['noveltyReservationStore'];
  verifyNoveltyReadiness: WorkerConfig['verifyNoveltyReadiness'];
  telemetryStore: WorkerConfig['telemetryStore'];
} = {
  leaseMs: 180_000,
  heartbeatMs: 25_000,
  maxSolveAttempts: 2,
  maxNodesPerAttempt: 300_000,
  maxElectiveCombinationAttempts: 200,
  generationMaxTimeMs: 120_000,
  semesterMaxTimeMs: 60_000,
  persistenceBatchSize: 200,
  enforceNovelty: false,
  noveltyThresholdPercent: PRODUCTION_NOVELTY_THRESHOLD_PERCENT,
  noveltyMaxAttempts: 16,
  onEvent: undefined,
  onAttemptClaimed: undefined,
  allocateRooms: undefined,
  loadTheatreCapacity: undefined,
  loadLabCapacity: undefined,
  loadReferenceSchedules: undefined,
  resolveConfigMeta: undefined,
  loadComparableHistory: undefined,
  noveltyReservationStore: undefined,
  verifyNoveltyReadiness: undefined,
  telemetryStore: undefined,
};

/**
 * Hard upper bound applied even if configuration is missing, zero, negative,
 * or unreasonably large. The worker must always have a finite timeout.
 */
export const HARD_MAX_GENERATION_TIME_MS = 15 * 60_000;

/**
 * How many consecutive lease renewal failures are tolerated before the
 * attempt is abandoned. Ownership must be provable; after this many failed
 * renewals the worker can no longer prove that it is still the only owner.
 */
export const MAX_CONSECUTIVE_LEASE_RENEWAL_FAILURES = 3;

export function effectiveGenerationTimeoutMs(configured?: number): number {
  const value =
    typeof configured === 'number' && Number.isFinite(configured) && configured > 0
      ? configured
      : DEFAULT_WORKER_CONFIG.generationMaxTimeMs;
  return Math.min(Math.max(1, value), HARD_MAX_GENERATION_TIME_MS);
}

// ---------------------------------------------------------------------------
// Worker state
// ---------------------------------------------------------------------------

interface ActiveAttempt {
  attemptId: string;
  leaseExpiresAt: Date;
  cancelled: boolean;
  cancelReason: string | null;
  /**
   * Consecutive lease renewal failures (transport errors or rejected
   * renewals). A single transient error is not proof that the lease was
   * lost; repeated failures mean ownership can no longer be proven.
   */
  renewalFailures: number;
}

export interface WorkerState {
  workerId: string;
  claimedGenerations: Map<string, ActiveAttempt>;
  shutdownRequested: boolean;
  activeRuns: Set<Promise<unknown>>;
}

export function createWorkerState(): WorkerState {
  return {
    workerId: crypto.randomUUID(),
    claimedGenerations: new Map(),
    shutdownRequested: false,
    activeRuns: new Set(),
  };
}

function truncateReport(report: string): string {
  return report.length > 8000 ? report.slice(0, 8000) : report;
}

// ---------------------------------------------------------------------------
// GenerationWorker
// ============================================================================

export class GenerationWorker {
  private readonly port: PersistencePort;
  private readonly solver: SolverRunner;
  private readonly config: typeof DEFAULT_WORKER_CONFIG;
  private readonly state: WorkerState;

  constructor(port: PersistencePort, solver: SolverRunner, config: WorkerConfig = {}) {
    this.port = port;
    this.solver = solver;
    const merged = { ...DEFAULT_WORKER_CONFIG, ...config };

    // The frozen solver runs synchronously, so an in-process heartbeat cannot
    // fire while it is solving. The lease must therefore outlive the maximum
    // configured solve window; otherwise a second dispatcher could steal the
    // attempt mid-solve.
    const solveWindow = effectiveGenerationTimeoutMs(merged.generationMaxTimeMs);
    merged.leaseMs = Math.max(merged.leaseMs, solveWindow + 60_000);

    this.config = merged;
    this.state = createWorkerState();
  }

  get workerId(): string {
    return this.state.workerId;
  }

  requestShutdown(): void {
    this.state.shutdownRequested = true;
    for (const attempt of this.state.claimedGenerations.values()) {
      attempt.cancelled = true;
      attempt.cancelReason = 'shutdown';
    }
  }

  isShutdownRequested(): boolean {
    return this.state.shutdownRequested;
  }

  /** Number of runs currently inside runGeneration(). */
  getActiveRunCount(): number {
    return this.state.activeRuns.size;
  }

  private cancelAttempt(generationId: string, reason: string): void {
    const attempt = this.state.claimedGenerations.get(generationId);
    if (attempt) {
      attempt.cancelled = true;
      attempt.cancelReason = reason;
    }
  }

  /**
   * Cancel one in-flight attempt without shutting the whole worker down. The
   * frozen solver cannot be interrupted, so every subsequent transition is
   * fenced by `attemptIsCancelled` and the attempt is abandoned.
   */
  cancelGeneration(generationId: string, reason = 'cancelled'): boolean {
    const attempt = this.state.claimedGenerations.get(generationId);
    if (!attempt) return false;
    attempt.cancelled = true;
    attempt.cancelReason = reason;
    return true;
  }

  private attemptIsCancelled(generationId: string): string | null {
    if (this.state.shutdownRequested) return 'shutdown';
    const attempt = this.state.claimedGenerations.get(generationId);
    if (!attempt) return 'lease_lost';
    return attempt.cancelled ? attempt.cancelReason ?? 'cancelled' : null;
  }

  // -------------------------------------------------------------------------
  // Claim
  // -------------------------------------------------------------------------

  async claimGeneration(
    generationId: string,
  ): Promise<
    | { ok: true; doc: GenerationDoc; attemptId: string }
    | { ok: false; reason: 'not_found' | 'not_claimable' | 'already_claimed' }
  > {
    if (this.state.shutdownRequested) {
      return { ok: false, reason: 'not_claimable' };
    }

    const attemptId = crypto.randomUUID();
    const leaseExpiresAt = new Date(Date.now() + this.config.leaseMs);

    const claimResult = await this.port.claimGeneration({
      generationId,
      expectedStatuses: ['PENDING', 'FAILED', 'PUBLISHED'],
      attemptId,
      leaseExpiresAt,
    });

    if (claimResult.ok) {
      this.state.claimedGenerations.set(generationId, {
        attemptId,
        leaseExpiresAt,
        cancelled: false,
        cancelReason: null,
        renewalFailures: 0,
      });
      this.config.onEvent?.(generationId, 'timetable:event', {
        type: 'GENERATION_ATTEMPT_CLAIMED',
        generationId,
        attemptId,
        leaseExpiresAt: leaseExpiresAt.toISOString(),
      });
      return { ok: true, doc: claimResult.doc, attemptId };
    }
    return { ok: false, reason: claimResult.reason };
  }

  // -------------------------------------------------------------------------
  // Lease heartbeat
  // -------------------------------------------------------------------------

  /**
   * Renew the lease of the active attempt.
   *
   * Returns `true` while ownership can still be proven and `false` once the
   * lease was definitively lost. The method never rejects: a transport error
   * is recorded and counted, but it must never escape as an unhandled
   * rejection (that would take the whole worker process down).
   */
  async renewLease(generationId: string): Promise<boolean> {
    const claimed = this.state.claimedGenerations.get(generationId);
    if (!claimed) return false;

    const leaseExpiresAt = new Date(Date.now() + this.config.leaseMs);
    let result: { ok: true } | { ok: false; reason: string };
    try {
      result = await this.port.renewLease({
        generationId,
        attemptId: claimed.attemptId,
        leaseExpiresAt,
      });
    } catch (error) {
      // A transport error is not proof that the lease was lost, but it is
      // proof that ownership can no longer be confirmed. Count it and give up
      // after MAX_CONSECUTIVE_LEASE_RENEWAL_FAILURES.
      claimed.renewalFailures++;
      this.config.onEvent?.(generationId, 'timetable:event', {
        type: 'GENERATION_LEASE_RENEWAL_FAILED',
        generationId,
        attemptId: claimed.attemptId,
        reason: error instanceof Error ? error.message : String(error),
        consecutiveFailures: claimed.renewalFailures,
      });
      if (claimed.renewalFailures >= MAX_CONSECUTIVE_LEASE_RENEWAL_FAILURES) {
        this.loseLease(generationId, 'lease_renewal_failed');
        return false;
      }
      return true;
    }

    if (result.ok) {
      claimed.leaseExpiresAt = leaseExpiresAt;
      claimed.renewalFailures = 0;
      return true;
    }

    // Lost ownership — never persist or complete after this point.
    this.loseLease(generationId, 'lease_lost');
    return false;
  }

  /**
   * Mark the attempt as no longer owning the generation. The attempt is
   * removed from the in-memory registry so no later transition can be
   * written, and the loss is reported as an observable event.
   */
  private loseLease(generationId: string, reason: string): void {
    const claimed = this.state.claimedGenerations.get(generationId);
    if (!claimed) return;
    claimed.cancelled = true;
    claimed.cancelReason = reason;
    this.config.onEvent?.(generationId, 'timetable:event', {
      type: 'GENERATION_LEASE_LOST',
      generationId,
      attemptId: claimed.attemptId,
      reason,
    });
    this.state.claimedGenerations.delete(generationId);
  }

  /**
   * Ownership assertion used before the (long and uninterruptible) solve.
   *
   * The lease is renewed so the solve window starts with a fresh lease, and
   * the attempt id is verified. A stale attempt must never burn a solve
   * window or write anything.
   */
  private async assertLeaseOwnership(
    generationId: string,
    attemptId: string,
  ): Promise<{ ok: true; leaseExpiresAt: Date } | { ok: false; reason: string }> {
    const claimed = this.state.claimedGenerations.get(generationId);
    if (!claimed || claimed.attemptId !== attemptId) {
      this.loseLease(generationId, 'lease_lost');
      return { ok: false, reason: 'lease_lost_before_solve' };
    }
    const renewed = await this.renewLease(generationId);
    if (!renewed) {
      return { ok: false, reason: 'lease_lost_before_solve' };
    }
    const current = this.state.claimedGenerations.get(generationId);
    if (!current || current.attemptId !== attemptId) {
      return { ok: false, reason: 'lease_lost_before_solve' };
    }
    return { ok: true, leaseExpiresAt: current.leaseExpiresAt };
  }

  // -------------------------------------------------------------------------
  // Run generation — claim → solve → persist → complete/fail
  // -------------------------------------------------------------------------

  async runGeneration(params: {
    generationId: string;
    termId: string;
    scope: Map<string, Set<string>> | null;
    loadSolverInput: () => Promise<SolverInput>;
    /** Job-level hook invoked with the new attempt id after the atomic claim. */
    onAttemptClaimed?: (attemptId: string) => void | Promise<void>;
    /** Dispatcher-side telemetry context (job id, enqueue time) for queue wait. */
    telemetryContext?: TelemetryContext;
  }): Promise<
    | { ok: true; scheduleCount: number; attemptId: string }
    | { ok: false; reason: string }
  > {
    const telemetry = AttemptTelemetry.begin({
      generationId: params.generationId,
      termId: params.termId,
      jobId: params.telemetryContext?.jobId ?? null,
      enqueuedAt: params.telemetryContext?.enqueuedAt ?? null,
      generationMaxTimeMs: this.config.generationMaxTimeMs,
      semesterMaxTimeMs: this.config.semesterMaxTimeMs,
    });
    const claim = await this.claimGeneration(params.generationId);
    if (claim.ok === false) {
      const result = { ok: false as const, reason: `claim_failed:${claim.reason}` };
      // Attempt id never existed, so the store rejects this record by design.
      telemetry.finalize(result);
      await this.persistTelemetry(telemetry);
      return result;
    }
    const { attemptId } = claim;
    telemetry.setAttemptId(attemptId);
    telemetry.mark('claimedAt');

    if (this.config.onAttemptClaimed) {
      try {
        await this.config.onAttemptClaimed(params.generationId, attemptId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.abandonIfStillOwner(params.generationId, attemptId, 'attempt_hook_failed');
        return { ok: false, reason: `attempt_hook_failed:${message}` };
      }
    }

    if (params.onAttemptClaimed) {
      try {
        await params.onAttemptClaimed(attemptId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.abandonIfStillOwner(params.generationId, attemptId, 'attempt_hook_failed');
        return { ok: false, reason: `attempt_hook_failed:${message}` };
      }
    }

    const runPromise = this.executeAttempt(params, attemptId, telemetry);
    this.state.activeRuns.add(runPromise);
    let attemptResult: { ok: true; scheduleCount: number; attemptId: string } | { ok: false; reason: string };
    try {
      attemptResult = await runPromise;
    } catch (error) {
      telemetry.finalizeException(error);
      await this.persistTelemetry(telemetry);
      this.state.activeRuns.delete(runPromise);
      this.state.claimedGenerations.delete(params.generationId);
      throw error;
    } finally {
      this.state.activeRuns.delete(runPromise);
      this.state.claimedGenerations.delete(params.generationId);
    }
    telemetry.finalize(attemptResult);
    await this.persistTelemetry(telemetry);
    return attemptResult;
  }

  /** Persist one bounded telemetry record. Never throws. */
  private async persistTelemetry(telemetry: AttemptTelemetry): Promise<void> {
    if (!this.config.telemetryStore) return;
    try {
      await this.config.telemetryStore.write(telemetry.snapshot());
    } catch (error) {
      console.error(
        JSON.stringify({
          scope: 'generation-dispatcher',
          event: 'attempt_telemetry_write_failed',
          generationId: telemetry.generationId,
          error: error instanceof Error ? error.message : String(error ?? 'unknown'),
        }),
      );
    }
  }

  private async executeAttempt(
    params: {
      generationId: string;
      termId: string;
      scope: Map<string, Set<string>> | null;
      loadSolverInput: () => Promise<SolverInput>;
    },
    attemptId: string,
    telemetry: AttemptTelemetry,
  ): Promise<
    | { ok: true; scheduleCount: number; attemptId: string }
    | { ok: false; reason: string }
  > {
    const generationId = params.generationId;
    const timeoutMs = effectiveGenerationTimeoutMs(this.config.generationMaxTimeMs);
    const attemptDeadline = Date.now() + timeoutMs;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    // Resolve the authoritative persisted 32-bit random seed for this generation.
    // New generations carry a cryptographically secure uint32 seed created at
    // POST /api/generations. Retries reuse the exact persisted seed. Legacy
    // generations without a seed receive a safe one-time persisted seed before
    // solving (never overwriting an existing seed).
    const currentGenDoc = await this.port.getGeneration(generationId);
    let generationSeed: number;
    if (isValidSeed(currentGenDoc?.randomSeed)) {
      generationSeed = currentGenDoc.randomSeed >>> 0;
    } else if (this.port.ensureGenerationSeed) {
      const assigned = await this.port.ensureGenerationSeed(
        generationId,
        generateCryptoSeed(),
      );
      generationSeed = isValidSeed(assigned)
        ? assigned >>> 0
        : deriveLegacySeedFromId(generationId);
    } else {
      generationSeed = deriveLegacySeedFromId(generationId);
    }

    // Heartbeat spans the whole attempt (claim → solve → persistence), not just
    // solver.run(). A long persistence phase must keep the lease alive.
    const heartbeat = setInterval(() => {
      // `renewLease` never rejects, but the extra catch guarantees that a
      // rejection can never become an unhandled rejection (which would kill
      // the worker process).
      void this.renewLease(generationId)
        .then((ok) => {
          if (!ok) this.cancelAttempt(generationId, 'lease_lost');
        })
        .catch(() => {
          this.cancelAttempt(generationId, 'lease_lost');
        });
    }, this.config.heartbeatMs);
    heartbeat.unref?.();

    // PHASE 32 (P31-B3) — Hoist reservation lifecycle handles outside `try` so
    // every failure/exception path (including outer `catch`) can release an
    // uncommitted reservation idempotently without releasing another worker's
    // reservation or revoking a safely committed reservation unless promotion
    // definitively fails.
    let activeReservationId: string | null = null;
    let committedReservationId: string | null = null;
    const releaseActiveReservation = async (reason: string): Promise<void> => {
      if (activeReservationId && this.config.noveltyReservationStore) {
        const resId = activeReservationId;
        activeReservationId = null;
        await this.config.noveltyReservationStore
          .releaseReservation({
            reservationId: resId,
            generationId,
            attemptId,
            reason,
          })
          .catch(() => undefined);
      }
    };
    const releaseFailedCommitReservation = async (reason: string): Promise<void> => {
      if (
        committedReservationId &&
        this.config.noveltyReservationStore?.releaseCommittedReservation
      ) {
        const resId = committedReservationId;
        committedReservationId = null;
        await this.config.noveltyReservationStore
          .releaseCommittedReservation({
            reservationId: resId,
            generationId,
            attemptId,
            reason,
          })
          .catch(() => undefined);
      }
    };

    try {
      const solving = await this.port.markSolving({ generationId, attemptId });
      if (!solving.ok) {
        return { ok: false, reason: `stale_worker_on_solve:${solving.reason}` };
      }
      telemetry.mark('solvingStartedAt');

      // Ownership assertion: renew the lease and verify the attempt id before
      // the long solve starts. Only one valid owner may ever solve.
      const ownership = await this.assertLeaseOwnership(generationId, attemptId);
      if (!ownership.ok) {
        await this.abandonIfStillOwner(generationId, attemptId, ownership.reason);
        return { ok: false, reason: ownership.reason };
      }
      telemetry.mark('leaseAssertedAt');
      this.config.onEvent?.(generationId, 'timetable:event', {
        type: 'GENERATION_ATTEMPT_STARTED',
        generationId,
        attemptId,
        termId: params.termId,
        leaseExpiresAt: ownership.leaseExpiresAt.toISOString(),
      });

      const input = await params.loadSolverInput();
      const integrityContext = buildScheduleIntegrityContext(input);
      telemetry.mark('inputLoadedAt');

      // Pre-solver assignment validation (ownership + scope). Errors fail the
      // generation before solver.run(); warnings are non-blocking.
      const courseMap = new Map<
        string,
        { unitId?: string | null; semesterId?: string | null; courseCode?: string }
      >();
      const staffMap = new Map<string, { unitId?: string | null; staffName?: string }>();
      for (const a of input.assignments) {
        if (a.course?.unitId !== undefined) {
          courseMap.set(a.courseId, {
            unitId: a.course.unitId,
            semesterId: a.course.semesterId,
            courseCode: a.course.courseCode,
          });
        }
        if (a.staff?.unitId !== undefined) {
          staffMap.set(a.staffId, {
            unitId: a.staff.unitId,
            staffName: a.staff.staffName,
          });
        }
      }
      const validation = validateAssignmentsForGeneration(
        input.assignments,
        input.scope,
        courseMap,
        staffMap,
        input.staffActivity,
      );
      if (validation.errors.length > 0) {
        const finishedAt = new Date();
        const marked = await this.port.failGeneration({
          generationId,
          attemptId,
          failureReport: validation.errors.map((e) => e.reason).join('; '),
          finishedAt,
        });
        return {
          ok: false,
          reason: `validation_failed:${marked.ok ? 'marked' : 'stale_worker'}`,
        };
      }

      telemetry.mark('inputValidatedAt');
      // The number of active theatres bounds how many combined lectures may
      // run in the same (day, period). All semesters share one physical room
      // inventory, so this is a generation-wide limit.
      let theatreCapacity = Number.POSITIVE_INFINITY;
      if (this.config.loadTheatreCapacity) {
        try {
          const capacity = await this.config.loadTheatreCapacity();
          if (Number.isFinite(capacity) && capacity > 0) theatreCapacity = Math.floor(capacity);
        } catch (error) {
          // A missing room inventory must not silently weaken the schedule:
          // fall back to unlimited only when the lookup itself fails, and log
          // it so the operator can see why.
          console.warn(
            `[generation] theatre capacity lookup failed for ${generationId}: ` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      let labCapacity = Number.POSITIVE_INFINITY;
      if (this.config.loadLabCapacity) {
        try {
          const capacity = await this.config.loadLabCapacity();
          if (Number.isFinite(capacity) && capacity > 0) labCapacity = Math.floor(capacity);
        } catch (error) {
          console.warn(
            `[generation] lab capacity lookup failed for ${generationId}: ` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      let referenceSchedules: PlacedSchedule[][] | undefined;
      let noveltyConfigFp: string | null = null;
      let noveltyInputFp: string | null = null;
      let comparableHistory: ComparableHistorySnapshot | null = null;

      if (this.config.enforceNovelty) {
        // PHASE 32 (P31-B1) — Fail closed if required novelty indexes are
        // missing or incompatible. Never accept or persist novelty-protected
        // generations without verified index readiness.
        if (this.config.verifyNoveltyReadiness) {
          let readiness: { ok: boolean; reason?: string };
          try {
            readiness = await this.config.verifyNoveltyReadiness();
          } catch (err) {
            readiness = {
              ok: false,
              reason: err instanceof Error ? err.message : String(err),
            };
          }
          if (!readiness.ok) {
            const msg = readiness.reason ?? 'required novelty indexes missing or incompatible';
            const marked = await this.port.failGeneration({
              generationId,
              attemptId,
              failureReport: `index_unavailable: ${msg}`,
              noveltyErrorCode: 'index_unavailable',
              finishedAt: new Date(),
            });
            return {
              ok: false,
              reason: `index_unavailable:${marked.ok ? 'marked' : 'stale_worker'}`,
            };
          }
        }

        try {
          const meta = this.config.resolveConfigMeta
            ? await this.config.resolveConfigMeta(params.termId)
            : { academicYear: null, examTypeId: null };
          const scopeEntries: SemesterScopeEntry[] = [];
          if (input.scope && input.scope.size > 0) {
            for (const [semId, secSet] of input.scope.entries()) {
              const sem = input.semesters.get(semId);
              const secIds =
                secSet && secSet.size > 0
                  ? [...secSet]
                  : [...input.sections.keys()];
              scopeEntries.push({
                semesterId: semId,
                semesterNo: sem?.semesterNo ?? null,
                sectionIds: secIds,
              });
            }
          } else {
            for (const [semId, sem] of input.semesters.entries()) {
              scopeEntries.push({
                semesterId: semId,
                semesterNo: sem.semesterNo ?? null,
                sectionIds: [...input.sections.keys()],
              });
            }
          }
          noveltyConfigFp = computeConfigFingerprintV1({
            academicYear: meta.academicYear,
            examTypeId: meta.examTypeId,
            termId: params.termId,
            semesters: scopeEntries,
            theatreCapacity: Number.isFinite(theatreCapacity) ? theatreCapacity : null,
          });
          noveltyInputFp = computeInputFingerprintV1(
            input,
            Number.isFinite(theatreCapacity) ? theatreCapacity : null,
          );

          if (!this.config.loadComparableHistory) {
            throw new Error('loadComparableHistory is not configured');
          }
          comparableHistory = await this.config.loadComparableHistory({
            termId: params.termId,
            excludeGenerationId: generationId,
            configFingerprint: noveltyConfigFp,
            inputFingerprint: noveltyInputFp,
          });
          referenceSchedules = comparableHistory.entries.map(
            (e) => e.rows as unknown as PlacedSchedule[],
          );
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          const marked = await this.port.failGeneration({
            generationId,
            attemptId,
            failureReport: `history_unavailable: ${msg}`,
            noveltyErrorCode: 'history_unavailable',
            finishedAt: new Date(),
          });
          return {
            ok: false,
            reason: `history_unavailable:${marked.ok ? 'marked' : 'stale_worker'}`,
          };
        }
      } else if (this.config.loadReferenceSchedules) {
        try {
          const refs = await this.config.loadReferenceSchedules(params.termId, generationId);
          if (refs.length > 0) referenceSchedules = refs;
        } catch {
          // Reference lookup is strictly soft/optional; never fail a generation.
        }
      }

      const solverConfig: SolverConfig = {
        generationMaxTimeMs: this.config.generationMaxTimeMs,
        semesterMaxTimeMs: this.config.semesterMaxTimeMs,
        maxNodesPerAttempt: this.config.maxNodesPerAttempt,
        maxSolveAttempts: this.config.maxSolveAttempts,
        maxElectiveCombinationAttempts: this.config.maxElectiveCombinationAttempts,
        theatreCapacity,
        labCapacity,
        randomSeed: generationSeed,
        ...(referenceSchedules ? { referenceSchedules } : {}),
        ...(this.config.enforceNovelty
          ? {
              enforceNovelty: true,
              noveltyThresholdPercent: this.config.noveltyThresholdPercent,
              noveltyMaxAttempts: this.config.noveltyMaxAttempts,
              noveltyHistory: referenceSchedules ?? [],
            }
          : {}),
      };

      // Cross-process cancellation: heartbeat failures mark the attempt
      // cancelled. The frozen solver cannot be interrupted, so we stop before
      // every persistence transition instead.
      const timeout = new Promise<{ kind: 'timeout' }>((resolve) => {
        timeoutHandle = setTimeout(
          () => resolve({ kind: 'timeout' }),
          Math.max(1, attemptDeadline - Date.now()),
        );
        // The handle is deliberately NOT unref'd: a hard timeout that can be
        // skipped because the event loop went idle is not a timeout. It is
        // always cleared in the `finally` block below, so it can never keep
        // the process alive past the attempt.
      });

      let outcome:
        | { kind: 'result'; result: SolverResult }
        | { kind: 'error'; error: unknown }
        | { kind: 'timeout' };
      telemetry.mark('solverStartedAt');
      try {
        outcome = await Promise.race([
          this.solver
            .run(input, solverConfig)
            .then((result) => ({ kind: 'result' as const, result }))
            .catch((error) => ({ kind: 'error' as const, error })),
          timeout,
        ]);
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
      telemetry.mark('solverEndedAt');
      if (outcome.kind === 'result') {
        telemetry.setDiagnostics(outcome.result.diagnostics ?? null, outcome.result.ok);
      }

      const cancellation = this.attemptIsCancelled(generationId);
      if (cancellation) {
        await this.abandonIfStillOwner(generationId, attemptId, cancellation);
        return { ok: false, reason: `cancelled:${cancellation}` };
      }

      if (outcome.kind === 'timeout') {
        const marked = await this.port.failGeneration({
          generationId,
          attemptId,
          failureReport: `Generation timed out after ${timeoutMs}ms`,
          finishedAt: new Date(),
        });
        return {
          ok: false,
          reason: `generation_timeout:${marked.ok ? 'marked' : 'stale_worker'}`,
        };
      }

      if (outcome.kind === 'error') {
        const message =
          outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
        const marked = await this.port.failGeneration({
          generationId,
          attemptId,
          failureReport: `Unexpected error: ${message}`,
          finishedAt: new Date(),
        });
        return {
          ok: false,
          reason: `worker_error:${marked.ok ? 'marked' : 'stale_worker'}`,
        };
      }

      const result = outcome.result;

      if (result.ok) {
        const schedules: AttemptScopedScheduleRow[] = result.schedules.map((s, index) => ({
          _id: `${generationId}:${attemptId}:${String(index).padStart(5, '0')}`,
          generationId,
          generationAttemptId: attemptId,
          termId: params.termId,
          teachingAssignmentId: s.teachingAssignmentId,
          teachingGroupId: s.teachingGroupId,
          dayOfWeek: s.dayOfWeek,
          startSlotId: s.startSlotId,
          endSlotId: s.endSlotId,
          startPeriodNo: s.startPeriodNo,
          endPeriodNo: s.endPeriodNo,
          scheduleStatus: s.scheduleStatus,
          scheduleType: s.scheduleType,
          meetingType: s.meetingType,
          courseCode: s.courseCode,
          courseName: s.courseName,
          staffName: s.staffName,
          staffIds: s.staffIds,
          sectionName: s.sectionName,
          sectionIds: s.sectionIds,
          semesterId: s.semesterId,
          semesterNo: s.semesterNo,
          electiveGroup: s.electiveGroup,
          createdAt: new Date(),
        }));

        if (this.config.allocateRooms) {
          telemetry.mark('roomAllocationStartedAt');
          const allocated = await this.config.allocateRooms(schedules, generationId);
          telemetry.mark('roomAllocationEndedAt');
          const reportForTelemetry = allocated.report as
            | { assigned?: number; unallocated?: number; issues?: unknown[] }
            | undefined;
          telemetry.setRoomAllocation(
            typeof reportForTelemetry?.assigned === 'number' ? reportForTelemetry.assigned : allocated.rows.length,
            Array.isArray(reportForTelemetry?.issues) ? reportForTelemetry.issues.length : 0,
          );
          schedules.length = 0;
          schedules.push(...allocated.rows);
          const report = allocated.report as
            | { assigned?: number; unallocated?: number; issues?: unknown[] }
            | undefined;
          if (report) {
            this.config.onEvent?.(generationId, 'room_allocation', report);
          }
          if (report && Array.isArray(report.issues) && report.issues.length > 0) {
            const summary = `room_allocation_unallocated:${report.issues.length}`;
            const marked = await this.port.failGeneration({
              generationId,
              attemptId,
              failureReport: summary,
              finishedAt: new Date(),
            });
            return { ok: false, reason: `room_allocation_incomplete:${marked.ok ? 'marked' : 'stale_worker'}` };
          }
        }

        // Independent post-solve / post-room-allocation gate. Nothing is
        // staged until the final rows reconstruct to a legal lecturer
        // occupancy under the approved exception rule. This runs after the
        // room allocator so a post-processing transformation cannot bypass
        // the hard constraint.
        telemetry.mark('prePersistIntegrityStartedAt');
        const prePersistIntegrity = validateScheduleIntegrity(schedules, integrityContext);
        telemetry.mark('prePersistIntegrityCheckedAt');
        telemetry.setIntegrityPrePersist(prePersistIntegrity.ok);
        this.config.onEvent?.(generationId, 'schedule_integrity', {
          stage: 'pre_persist',
          ok: prePersistIntegrity.ok,
          checkedRows: prePersistIntegrity.checkedRows,
          checkedStaffSlots: prePersistIntegrity.checkedStaffSlots,
          issues: prePersistIntegrity.issues.length,
        });
        if (!prePersistIntegrity.ok) {
          const report = `schedule_integrity_failed (pre-persist):\n${formatIntegrityIssues(prePersistIntegrity)}`;
          const marked = await this.port.failGeneration({
            generationId,
            attemptId,
            failureReport: report,
            finishedAt: new Date(),
          });
          return {
            ok: false,
            reason: `schedule_integrity_failed:${marked.ok ? 'marked' : 'stale_worker'}`,
          };
        }

        // PHASE 29 — Strict fail-closed novelty gate & concurrency-safe atomic
        // reservation BEFORE persistence. No malformed, hard-invalid, duplicate,
        // or below-20% candidate can ever be staged or persisted.
        let acceptedStructuralIdentity: string | null = null;

        if (this.config.enforceNovelty && noveltyConfigFp && noveltyInputFp && comparableHistory) {
          if (this.config.noveltyReservationStore) {
            const reserved = await this.config.noveltyReservationStore.acquireAndReserve({
              configFingerprint: noveltyConfigFp,
              inputFingerprint: noveltyInputFp,
              generationId,
              attemptId,
              candidateRows: schedules,
              integrityResult: prePersistIntegrity,
              committedHistory: comparableHistory,
              thresholdPercent: this.config.noveltyThresholdPercent,
              leaseMs: this.config.leaseMs,
            });
            if (!reserved.ok) {
              const apiCode =
                reserved.reason === 'reservation_conflict'
                  ? 'reservation_conflict'
                  : reserved.gateResult && !reserved.gateResult.acceptable
                    ? mapGateReasonToApiError(
                        reserved.gateResult.reason as Exclude<
                          typeof reserved.gateResult.reason,
                          'ok' | 'first_generation'
                        >,
                      )
                    : 'novelty_unavailable';
              const marked = await this.port.failGeneration({
                generationId,
                attemptId,
                failureReport: `${apiCode}: ${reserved.message}`,
                noveltyErrorCode: apiCode,
                finishedAt: new Date(),
              });
              return {
                ok: false,
                reason: `${apiCode}:${marked.ok ? 'marked' : 'stale_worker'}`,
              };
            }
            activeReservationId = reserved.reservationId;
            acceptedStructuralIdentity = reserved.structuralIdentity;
          } else {
            const gate = evaluateNoveltyGate(
              {
                rows: schedules,
                configFingerprint: noveltyConfigFp,
                inputFingerprint: noveltyInputFp,
              },
              comparableHistory,
              {
                thresholdPercent: this.config.noveltyThresholdPercent,
                integrityResult: prePersistIntegrity,
                requireIntegrity: true,
                requireFingerprints: true,
              },
            );
            if (!gate.acceptable || !gate.identity) {
              const apiCode = !gate.acceptable
                ? mapGateReasonToApiError(
                    gate.reason as Exclude<typeof gate.reason, 'ok' | 'first_generation'>,
                  )
                : 'invalid_candidate';
              const marked = await this.port.failGeneration({
                generationId,
                attemptId,
                failureReport: `${apiCode}: ${gate.issues[0]?.message ?? gate.reason}`,
                noveltyErrorCode: apiCode,
                finishedAt: new Date(),
              });
              return {
                ok: false,
                reason: `${apiCode}:${marked.ok ? 'marked' : 'stale_worker'}`,
              };
            }
            acceptedStructuralIdentity = gate.identity;
          }
        }

        const resultHash = computeResultHash(schedules);

        telemetry.mark('persistenceStartedAt');
        const begun = await this.port.beginPersistence({
          generationId,
          attemptId,
          expectedScheduleCount: schedules.length,
          resultHash,
          ...(this.config.enforceNovelty
            ? {
                noveltyEnforced: true,
                noveltyReservationId: activeReservationId,
                structuralIdentity: acceptedStructuralIdentity,
                configFingerprint: noveltyConfigFp,
                inputFingerprint: noveltyInputFp,
              }
            : {}),
        });
        if (!begun.ok) {
          await releaseActiveReservation(`persistence_not_started:${begun.reason}`);
          return { ok: false, reason: `persistence_not_started:${begun.reason}` };
        }

        const batchSize = Math.max(1, this.config.persistenceBatchSize);
        for (let i = 0; i < schedules.length; i += batchSize) {
          const cancelled = this.attemptIsCancelled(generationId);
          if (cancelled) {
            await releaseActiveReservation(`cancelled:${cancelled}`);
            await this.abandonIfStillOwner(generationId, attemptId, cancelled);
            return { ok: false, reason: `cancelled:${cancelled}` };
          }
          if (Date.now() > attemptDeadline) {
            await releaseActiveReservation('generation_timeout');
            const marked = await this.port.failGeneration({
              generationId,
              attemptId,
              failureReport: `Generation timed out after ${timeoutMs}ms during persistence`,
              finishedAt: new Date(),
            });
            return {
              ok: false,
              reason: `generation_timeout:${marked.ok ? 'marked' : 'stale_worker'}`,
            };
          }
          const batch = schedules.slice(i, i + batchSize);
          const inserted = await this.port.insertSchedules(batch, {
            leaseExpiresAt: this.state.claimedGenerations.get(generationId)?.leaseExpiresAt,
          });
          if (!inserted.ok) {
            await releaseActiveReservation(`stale_worker:${inserted.reason}`);
            await this.abandonIfStillOwner(
              generationId,
              attemptId,
              `stale_worker_during_persistence:${inserted.reason}`,
            );
            return { ok: false, reason: `stale_worker_during_persistence:${inserted.reason}` };
          }
        }
        telemetry.mark('persistedAt');
        telemetry.setPersistence(schedules.length, schedules.length, resultHash);

        // Independent pre-promotion gate on the exact staged rows (not just
        // the in-memory copy). A failed validation discards the attempt's
        // staging rows before failing the generation, so an invalid attempt
        // can never look like a successful draft or be promoted by recovery.
        telemetry.mark('prePromotionIntegrityStartedAt');
        const stagedRows = await this.port.readAttemptSchedules(generationId, attemptId);
        const prePromotionIntegrity = validateScheduleIntegrity(stagedRows, integrityContext);
        telemetry.mark('prePromotionIntegrityCheckedAt');
        telemetry.setIntegrityPrePromotion(prePromotionIntegrity.ok);
        this.config.onEvent?.(generationId, 'schedule_integrity', {
          stage: 'pre_promotion',
          ok: prePromotionIntegrity.ok,
          checkedRows: prePromotionIntegrity.checkedRows,
          checkedStaffSlots: prePromotionIntegrity.checkedStaffSlots,
          issues: prePromotionIntegrity.issues.length,
        });
        if (!prePromotionIntegrity.ok) {
          await releaseActiveReservation('schedule_integrity_failed_pre_promotion');
          await this.port.discardAttemptSchedules(generationId, attemptId);
          const report = `schedule_integrity_failed (pre-promotion):\n${formatIntegrityIssues(prePromotionIntegrity)}`;
          const marked = await this.port.failGeneration({
            generationId,
            attemptId,
            failureReport: report,
            finishedAt: new Date(),
          });
          return {
            ok: false,
            reason: `schedule_integrity_failed:${marked.ok ? 'marked' : 'stale_worker'}`,
          };
        }

        // Verify & commit novelty reservation ownership right before promotion
        if (activeReservationId && this.config.noveltyReservationStore) {
          const committed = await this.config.noveltyReservationStore.commitReservation({
            reservationId: activeReservationId,
            generationId,
            attemptId,
          });
          if (!committed.ok) {
            await releaseActiveReservation(`commit_failed:${committed.reason}`);
            await this.port.discardAttemptSchedules(generationId, attemptId);
            const marked = await this.port.failGeneration({
              generationId,
              attemptId,
              failureReport: `reservation_conflict: novelty reservation could not be committed (${committed.reason})`,
              noveltyErrorCode: 'reservation_conflict',
              finishedAt: new Date(),
            });
            return {
              ok: false,
              reason: `reservation_conflict:${marked.ok ? 'marked' : 'stale_worker'}`,
            };
          }
          committedReservationId = activeReservationId;
          activeReservationId = null;
        }

        telemetry.mark('promotionStartedAt');
        const promoted = await this.port.completeGeneration({
          generationId,
          attemptId,
          expectedScheduleCount: schedules.length,
          resultHash,
          finishedAt: new Date(),
          structuralIdentity: acceptedStructuralIdentity,
          configFingerprint: noveltyConfigFp,
          inputFingerprint: noveltyInputFp,
          validateRows: (rows) => {
            const result = validateScheduleIntegrity(rows, integrityContext);
            return result.ok ? [] : [formatIntegrityIssues(result)];
          },
        });
        telemetry.mark('promotedAt');
        telemetry.setPromotionFence(promoted.ok);

        if (!promoted.ok) {
          if (promoted.reason === 'integrity_failed') {
            await releaseFailedCommitReservation('complete_failed:integrity_failed');
            await this.port.discardAttemptSchedules(generationId, attemptId);
            const marked = await this.port.failGeneration({
              generationId,
              attemptId,
              failureReport: 'schedule_integrity_failed (promotion fence)',
              noveltyErrorCode: 'hard_constraint_violation',
              finishedAt: new Date(),
            });
            return {
              ok: false,
              reason: `schedule_integrity_failed:${marked.ok ? 'marked' : 'stale_worker'}`,
            };
          }
          if (
            promoted.reason === 'not_found' ||
            promoted.reason === 'incomplete_persistence' ||
            promoted.reason === 'result_hash_mismatch' ||
            promoted.reason === 'invalid_state'
          ) {
            await releaseFailedCommitReservation(`complete_failed:${promoted.reason}`);
          }
          return { ok: false, reason: `complete_failed:${promoted.reason}` };
        }
        // Generation is now COMPLETED; keep committed reservation permanently.
        committedReservationId = null;

        this.config.onEvent?.(generationId, 'timetable:event', {
          type: 'GENERATION_COMPLETED',
          generationId,
          termId: params.termId,
          attemptId,
          scheduleCount: schedules.length,
          diagnostics: result.diagnostics,
        });
        return { ok: true, scheduleCount: schedules.length, attemptId };
      }

      const finishedAt = new Date();
      const solverErrorCode = classifyFailureCode(null, result.failureReport);
      const marked = await this.port.failGeneration({
        generationId,
        attemptId,
        failureReport: result.failureReport,
        noveltyErrorCode: solverErrorCode,
        finishedAt,
      });

      if (marked.ok) {
        this.config.onEvent?.(generationId, 'timetable:event', {
          type: 'GENERATION_FAILED',
          generationId,
          termId: params.termId,
          attemptId,
          failureReport: result.failureReport,
          noveltyErrorCode: solverErrorCode,
        });
        return { ok: false, reason: `solve_failed:${result.failureReport}` };
      }
      return { ok: false, reason: 'stale_worker_on_fail' };
    } catch (error) {
      await releaseActiveReservation('unexpected_worker_error');
      const message = error instanceof Error ? error.message : String(error);
      await this.port
        .failGeneration({
          generationId,
          attemptId,
          failureReport: truncateReport(`Unexpected error: ${message}`),
          noveltyErrorCode: classifyFailureCode(null, message),
          finishedAt: new Date(),
        })
        .catch(() => undefined);
      return { ok: false, reason: `worker_error:${message}` };
    } finally {
      clearInterval(heartbeat);
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  private async abandonIfStillOwner(
    generationId: string,
    attemptId: string,
    reason: string,
  ): Promise<void> {
    const result = await this.port
      .abandonAttempt({ generationId, attemptId, reason, now: new Date() })
      .catch(() => ({ ok: false as const, reason: 'abandon_failed' }));
    this.config.onEvent?.(generationId, 'timetable:event', {
      type: 'GENERATION_ATTEMPT_ABANDONED',
      generationId,
      attemptId,
      reason,
      abandoned: result.ok,
    });
  }

  // -------------------------------------------------------------------------
  // Expired-lease recovery
  // -------------------------------------------------------------------------

  async recoverExpiredLeases(before: Date): Promise<LeaseRecoveryResult[]> {
    const expired = await this.port.recoverExpiredLeases({ before });
    for (const result of expired) {
      if (result.action === 'promoted') {
        this.config.onEvent?.(result.generationId, 'timetable:event', {
          type: 'GENERATION_RECOVERED',
          generationId: result.generationId,
          attemptId: result.attemptId,
          action: result.action,
          persistedScheduleCount: result.persistedScheduleCount,
        });
      }
    }
    return expired;
  }

  // -------------------------------------------------------------------------
  // Graceful shutdown
  // -------------------------------------------------------------------------

  /**
   * Stop claiming, wait up to graceMs for in-flight work, then fence off every
   * remaining attempt. A frozen-solver computation may keep running in the
   * background; it is marked cancelled and can never persist or complete.
   */
  async shutdown(graceMs = 5_000): Promise<{ abandoned: string[] }> {
    this.requestShutdown();

    const active = [...this.state.activeRuns];
    if (active.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(active),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, graceMs));
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }

    const abandoned: string[] = [];
    for (const [generationId, attempt] of this.state.claimedGenerations) {
      const result = await this.port.abandonAttempt({
        generationId,
        attemptId: attempt.attemptId,
        reason: 'shutdown',
        now: new Date(),
      });
      if (result.ok) abandoned.push(generationId);
      this.state.claimedGenerations.delete(generationId);
    }
    return { abandoned };
  }
}

// Re-export the pure classifier so callers can test recovery policy without a
// database (kept here to avoid an extra import path for existing consumers).
export { classifyExpiredAttempt, canTransitionPersistence };
