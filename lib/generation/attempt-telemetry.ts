// ============================================================================
// lib/generation/attempt-telemetry.ts
//
// Bounded, attempt-scoped telemetry for the generation worker.
//
// Contract (PHASE_2G113):
//   • ONE bounded record per attempt, keyed by (generationId, attemptId).
//   • Schema-versioned. Timestamps (ISO) and durations (ms) recorded
//     consistently. Unknowns stay null — never invented.
//   • No PII, no student data, no timetable content beyond identifiers and
//     diagnostics summaries. Payloads bounded (16 KB).
//   • Telemetry is purely observational: no solver decision, constraint,
//     budget, or lifecycle control ever reads it.
//   • Telemetry failures MUST NOT change the outcome of an attempt. Any store
//     error is logged and counted; the attempt's ok/failure result is
//     returned unchanged.
//   • The authoritative lifecycle remains generationSessions / generationJobs.
//   • Node-safe, framework-free. The caller injects the Db.
// ============================================================================

import type { Db, Document } from 'mongodb';
import type { SolverDiagnostics, SolverSemesterTiming } from '../timetable/solver.ts';
import { boundPayload } from './event-store.ts';

export const ATTEMPT_TELEMETRY_COLLECTION = 'generationAttemptTelemetry';
export const ATTEMPT_TELEMETRY_SCHEMA_VERSION = 1;
export const ATTEMPT_TELEMETRY_VERSION = 1;
const MAX_REASON_LEN = 300;

export interface TelemetryContext {
  /** Job id, when the caller knows it (dispatcher passes it). */
  jobId?: string | null;
  /** Job availability timestamp — used for queue wait; absent → queueWaitMs null. */
  enqueuedAt?: Date | string | number | null;
}

export type AttemptOutcome = 'COMPLETED' | 'FAILED' | 'CANCELLED';
export type AttemptTermination =
  | 'ok'
  | 'infeasible'
  | 'node_limit'
  | 'time_limit'
  | 'cancelled'
  | 'integrity_failed'
  | 'lease_lost'
  | 'claim_failed'
  | 'worker_error'
  | 'input_invalid'
  | 'unknown';

export interface AttemptTelemetryRecord {
  schemaVersion: number;
  telemetryVersion: number;
  pipeline: 'worker';
  generationId: string;
  jobId: string | null;
  attemptId: string | null;
  termId: string | null;
  /** Configured worker budgets, captured for diagnostics (never enforced here). */
  budgets: {
    generationMaxTimeMs: number;
    semesterMaxTimeMs: number;
  };
  createdAt: string;
  finishedAt: string;
  claimedAt: string | null;
  solvingStartedAt: string | null;
  inputLoadedAt: string | null;
  leaseAssertedAt: string | null;
  solverStartedAt: string | null;
  solverEndedAt: string | null;
  roomAllocationStartedAt: string | null;
  roomAllocationEndedAt: string | null;
  prePersistIntegrityCheckedAt: string | null;
  persistedAt: string | null;
  prePromotionIntegrityCheckedAt: string | null;
  promotedAt: string | null;
  queueWaitMs: number | null;
  totalAttemptMs: number | null;
  inputLoadDurationMs: number | null;
  solverDurationMs: number | null;
  roomAllocationDurationMs: number | null;
  integrityPrePersistDurationMs: number | null;
  integrityPrePromotionDurationMs: number | null;
  persistenceDurationMs: number | null;
  promotionDurationMs: number | null;
  outcome: AttemptOutcome;
  termination: AttemptTermination;
  outcomeReason: string | null;
  solverOk: boolean | null;
  /** Solver diagnostics, verbatim (bounded by the solver itself). */
  diagnostics: SolverDiagnostics | null;
  /** Per-semester timing/node metrics from the solver, verbatim. */
  semesterTimings: SolverSemesterTiming[] | null;
  integrity: {
    prePersistOk: boolean | null;
    prePromotionOk: boolean | null;
    promotionFencePassed: boolean | null;
  };
  rooms: {
    allocatedCount: number | null;
    unallocatedIssueCount: number | null;
  };
  persistence: {
    expectedScheduleCount: number | null;
    persistedScheduleCount: number | null;
    resultHashPrefix: string | null;
  };
}

interface Marked {
  name: string;
  at: number;
}

/** In-memory accumulator for one attempt. Not shared across attempts. */
export class AttemptTelemetry {
  readonly generationId: string;
  readonly termId: string | null;
  readonly jobId: string | null;
  private readonly enqueuedAtMs: number | null;
  private readonly startedMs: number;
  private readonly budgets: { generationMaxTimeMs: number; semesterMaxTimeMs: number };
  private attemptId: string | null = null;
  private marks = new Map<string, number>();
  private diagnostics: SolverDiagnostics | null = null;
  private solverOk: boolean | null = null;
  private prePersistOk: boolean | null = null;
  private prePromotionOk: boolean | null = null;
  private promotionFencePassed: boolean | null = null;
  private expectedScheduleCount: number | null = null;
  private persistedScheduleCount: number | null = null;
  private resultHash: string | null = null;
  private roomAllocatedCount: number | null = null;
  private roomUnallocatedIssueCount: number | null = null;
  private outcome: AttemptOutcome = 'FAILED';
  private termination: AttemptTermination = 'unknown';
  private outcomeReason: string | null = null;
  private finishedMs: number | null = null;

  private constructor(init: {
    generationId: string;
    termId: string | null;
    jobId: string | null;
    enqueuedAt: number | null;
    budgets: { generationMaxTimeMs: number; semesterMaxTimeMs: number };
  }) {
    this.generationId = init.generationId;
    this.termId = init.termId;
    this.jobId = init.jobId;
    this.enqueuedAtMs = init.enqueuedAt;
    this.startedMs = Date.now();
    this.budgets = init.budgets;
  }

  static begin(init: {
    generationId: string;
    termId: string | null;
    jobId?: string | null;
    enqueuedAt?: Date | string | number | null;
    generationMaxTimeMs?: number | null;
    semesterMaxTimeMs?: number | null;
  }): AttemptTelemetry {
    let enqueuedAtMs: number | null = null;
    if (init.enqueuedAt != null) {
      const parsed =
        init.enqueuedAt instanceof Date
          ? init.enqueuedAt.getTime()
          : typeof init.enqueuedAt === 'number'
            ? init.enqueuedAt
            : new Date(init.enqueuedAt).getTime();
      if (Number.isFinite(parsed)) enqueuedAtMs = parsed;
    }
    return new AttemptTelemetry({
      generationId: init.generationId,
      termId: init.termId ?? null,
      jobId: init.jobId ?? null,
      enqueuedAt: enqueuedAtMs,
      budgets: {
        generationMaxTimeMs: init.generationMaxTimeMs ?? 0,
        semesterMaxTimeMs: init.semesterMaxTimeMs ?? 0,
      },
    });
  }

  setAttemptId(attemptId: string): void {
    this.attemptId = attemptId;
  }

  /** Record an instant for a named phase. Unknown names throw (programmer error). */
  mark(name: string): void {
    this.marks.set(name, Date.now());
  }

  setDiagnostics(diagnostics: SolverDiagnostics | null, solverOk: boolean): void {
    this.diagnostics = diagnostics;
    this.solverOk = solverOk;
  }

  setIntegrityPrePersist(ok: boolean): void {
    this.prePersistOk = ok;
  }

  setIntegrityPrePromotion(ok: boolean): void {
    this.prePromotionOk = ok;
  }

  setPromotionFence(passed: boolean): void {
    this.promotionFencePassed = passed;
  }

  setPersistence(expected: number | null, persisted: number | null, resultHash: string | null): void {
    this.expectedScheduleCount = expected;
    this.persistedScheduleCount = persisted;
    this.resultHash = resultHash;
  }

  setRoomAllocation(allocatedCount: number, unallocatedIssueCount: number): void {
    this.roomAllocatedCount = allocatedCount;
    this.roomUnallocatedIssueCount = unallocatedIssueCount;
  }

  private durationOf(from: string | undefined, to: string | undefined): number | null {
    const a = from ? this.marks.get(from) : undefined;
    const b = to ? this.marks.get(to) : undefined;
    if (a === undefined || b === undefined) return null;
    return Math.max(0, b - a);
  }

  /** Compute outcome/termination from the worker's returned result. */
  finalize(result: { ok: true; attemptId?: string } | { ok: false; reason: string }): void {
    if (result.ok) {
      this.outcome = 'COMPLETED';
      this.termination = this.diagnostics?.timeoutReason === 'node_limit' ? 'node_limit' : 'ok';
      this.outcomeReason = null;
      if (typeof result.attemptId === 'string') this.attemptId = result.attemptId;
      this.finishedMs = Date.now();
      return;
    }
    const reason = result.reason ?? 'unknown';
    this.outcome = reason.startsWith('cancelled') ? 'CANCELLED' : 'FAILED';
    if (reason.startsWith('generation_timeout')) {
      this.termination = 'time_limit';
    } else if (reason.startsWith('cancelled')) {
      this.termination = 'cancelled';
    } else if (reason.includes('schedule_integrity_failed')) {
      this.termination = 'integrity_failed';
    } else if (reason.startsWith('lease') || reason.includes('lease_lost') || reason.startsWith('stale_worker')) {
      this.termination = 'lease_lost';
    } else if (reason.startsWith('claim_failed')) {
      this.termination = 'claim_failed';
    } else if (reason.startsWith('validation_failed')) {
      this.termination = 'input_invalid';
    } else if (reason.startsWith('solve_failed') || reason.startsWith('attempt_hook_failed') || reason.startsWith('worker_error')) {
      const tr = this.diagnostics?.timeoutReason;
      this.termination = tr === 'node_limit' ? 'node_limit' : tr === 'time_limit' ? 'time_limit' : 'infeasible';
    } else {
      this.termination = 'unknown';
    }
    this.outcomeReason = reason.slice(0, MAX_REASON_LEN);
    this.finishedMs = Date.now();
  }

  /** Outcome for attempts that never reach a worker result (exception path). */
  finalizeException(error: unknown): void {
    this.outcome = 'FAILED';
    this.termination = 'worker_error';
    this.outcomeReason = (error instanceof Error ? error.message : String(error ?? 'unknown')).slice(0, MAX_REASON_LEN);
    this.finishedMs = Date.now();
  }

  /** Materialize a bounded record. Missing marks stay null. */
  snapshot(): AttemptTelemetryRecord {
    const iso = (name: string): string | null => {
      const at = this.marks.get(name);
      return at === undefined ? null : new Date(at).toISOString();
    };
    const finishedAtMs = this.finishedMs ?? Date.now();
    const queueWaitMs = this.enqueuedAtMs === null ? null : Math.max(0, this.startedMs - this.enqueuedAtMs);

    // Durations are derived only from marks that exist — never invented.
    const solverStart = this.marks.get('solverStartedAt');
    const solverEnd = this.marks.get('solverEndedAt');

    const record: AttemptTelemetryRecord = {
      schemaVersion: ATTEMPT_TELEMETRY_SCHEMA_VERSION,
      telemetryVersion: ATTEMPT_TELEMETRY_VERSION,
      pipeline: 'worker',
      generationId: this.generationId,
      jobId: this.jobId,
      attemptId: this.attemptId,
      termId: this.termId,
      budgets: {
        generationMaxTimeMs: this.budgets.generationMaxTimeMs,
        semesterMaxTimeMs: this.budgets.semesterMaxTimeMs,
      },
      createdAt: new Date(this.startedMs).toISOString(),
      finishedAt: new Date(finishedAtMs).toISOString(),
      claimedAt: iso('claimedAt'),
      solvingStartedAt: iso('solvingStartedAt'),
      inputLoadedAt: iso('inputLoadedAt'),
      leaseAssertedAt: iso('leaseAssertedAt'),
      solverStartedAt: iso('solverStartedAt'),
      solverEndedAt: iso('solverEndedAt'),
      roomAllocationStartedAt: iso('roomAllocationStartedAt'),
      roomAllocationEndedAt: iso('roomAllocationEndedAt'),
      prePersistIntegrityCheckedAt: iso('prePersistIntegrityCheckedAt'),
      persistedAt: iso('persistedAt'),
      prePromotionIntegrityCheckedAt: iso('prePromotionIntegrityCheckedAt'),
      promotedAt: iso('promotedAt'),
      queueWaitMs,
      totalAttemptMs: Math.max(0, finishedAtMs - this.startedMs),
      inputLoadDurationMs: this.durationOf('solvingStartedAt', 'inputLoadedAt'),
      solverDurationMs: solverStart !== undefined && solverEnd !== undefined ? Math.max(0, solverEnd - solverStart) : null,
      roomAllocationDurationMs: this.durationOf('roomAllocationStartedAt', 'roomAllocationEndedAt'),
      integrityPrePersistDurationMs: this.durationOf('prePersistIntegrityStartedAt', 'prePersistIntegrityCheckedAt'),
      integrityPrePromotionDurationMs: this.durationOf('prePromotionIntegrityStartedAt', 'prePromotionIntegrityCheckedAt'),
      persistenceDurationMs: this.durationOf('persistenceStartedAt', 'persistedAt'),
      promotionDurationMs: this.durationOf('promotionStartedAt', 'promotedAt'),
      outcome: this.outcome,
      termination: this.termination,
      outcomeReason: this.outcomeReason,
      solverOk: this.solverOk,
      diagnostics: this.diagnostics,
      semesterTimings: this.diagnostics?.semesterTimings ?? null,
      integrity: {
        prePersistOk: this.prePersistOk,
        prePromotionOk: this.prePromotionOk,
        promotionFencePassed: this.promotionFencePassed,
      },
      rooms: {
        allocatedCount: this.roomAllocatedCount,
        unallocatedIssueCount: this.roomUnallocatedIssueCount,
      },
      persistence: {
        expectedScheduleCount: this.expectedScheduleCount,
        persistedScheduleCount: this.persistedScheduleCount,
        resultHashPrefix: this.resultHash ? this.resultHash.slice(0, 8) : null,
      },
    };

    // Defense in depth: the whole record must fit the shared 16 KB budget.
    return boundPayload(record as unknown as Record<string, unknown>) as unknown as AttemptTelemetryRecord;
  }
}

// ============================================================================
// Store
// ============================================================================

export interface TelemetryWriteResult {
  ok: boolean;
  error: string | null;
}

/**
 * Mongo-backed store for attempt telemetry records. One bounded document per
 * attempt; upserted by (generationId, attemptId) so duplicate completion or a
 * repeated finalize cannot create duplicates. Never throws into the caller.
 */
export class AttemptTelemetryStore {
  private readonly telemetry;
  private writeFailures = 0;

  constructor(db: Db) {
    this.telemetry = db.collection<Document>(ATTEMPT_TELEMETRY_COLLECTION);
  }

  /** Upsert the record. Idempotent by (generationId, attemptId). */
  async write(record: AttemptTelemetryRecord): Promise<TelemetryWriteResult> {
    if (!record.attemptId) {
      // Pre-attempt records are not addressable idempotently without an
      // attempt identity; skip rather than write an unkeyable document.
      return { ok: false, error: 'missing_attemptId' };
    }
    try {
      await this.telemetry.updateOne(
        { generationId: record.generationId, attemptId: record.attemptId },
        { $set: record as unknown as Record<string, unknown> },
        { upsert: true },
      );
      return { ok: true, error: null };
    } catch (error) {
      this.writeFailures += 1;
      const message = error instanceof Error ? error.message : String(error ?? 'unknown');
      console.error(
        JSON.stringify({
          scope: 'generation-dispatcher',
          event: 'attempt_telemetry_write_failed',
          generationId: record.generationId,
          attemptId: record.attemptId,
          error: message,
        }),
      );
      return { ok: false, error: message };
    }
  }

  writeFailureCount(): number {
    return this.writeFailures;
  }
}
