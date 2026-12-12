// ============================================================================
// lib/generation/dispatcher-runtime.ts
//
// Composition root for the opt-in generation dispatcher.
//
// Nothing here is imported by an HTTP route. The dispatcher script is the only
// entry point, which keeps solving out of request lifecycles.
// ============================================================================

import type { Db, Document } from 'mongodb';
import type { DispatcherDeps, DispatcherEvent } from './dispatcher.ts';
import { defaultDispatcherObserver } from './dispatcher.ts';
import { MongoGenerationJobRepository } from './job-repository.ts';
import { MongoGenerationRepository } from './mongo-repository.ts';
import { GenerationWorker, effectiveGenerationTimeoutMs } from './worker.ts';
import { AttemptTelemetryStore } from './attempt-telemetry.ts';
import { loadSolverInput, parseGenerationScope } from './input-loader.ts';
import { allocateRoomsForGeneration, countActiveLabs, countActiveTheatres } from './room-allocation-service.ts';
import { GenerationLifecycleCoordinator } from './lifecycle-coordinator.ts';
import { solveTimetable, type PlacedSchedule } from '../timetable/solver.ts';
import { scheduleFilterForGeneration } from './read-scope.ts';
import {
  PRODUCTION_NOVELTY_THRESHOLD_PERCENT,
} from './novelty-gate.ts';
import { loadComparableHistoryBatched } from './history-loader.ts';
import { verifyRequiredNoveltyIndexes } from './indexes.ts';
import { MongoNoveltyReservationStore } from './novelty-reservation.ts';
import type { GenerationDoc } from './worker.ts';

export interface DispatcherRuntimeOptions {
  workerId?: string;
  jobLeaseMs?: number;
  heartbeatMs?: number;
  generationMaxTimeMs?: number;
  /**
   * Per-semester solver wall-clock budget, forwarded to the worker (and from
   * there to the solver as `semesterMaxTimeMs`). When unset, the worker's
   * built-in default (60 s) applies, which is too small for Semester 6 with
   * the corrected solver; the live FINAL dispatcher passes 540 s.
   */
  semesterMaxTimeMs?: number;
  onEvent?: (event: DispatcherEvent) => void;
  /**
   * Worker-side completion hook, same signature as the worker's `onEvent`
   * (generationId, event, payload). Used by the dispatcher to capture the
   * worker's completion diagnostics; never used by the generation lifecycle
   * for control flow.
   */
  onWorkerEvent?: (generationId: string, event: string, payload: unknown) => void | Promise<void>;
  /** Claim only this exact job instead of the oldest pending job. */
  requestedJob?: {
    jobId: string;
    generationId: string;
    expectedScope: Map<string, Set<string>> | null;
  };
  /**
   * PHASE_2G118 — restrict plain claims to jobs carrying an explicit dispatch
   * authorization marker (the automatic background worker). Operator CLI
   * dispatchers leave this unset.
   */
  authorizedOnly?: boolean;
}

export function createDispatcherDeps(
  db: Db,
  options: DispatcherRuntimeOptions = {},
): DispatcherDeps {
  const jobs = new MongoGenerationJobRepository(db);
  const coordinator = new GenerationLifecycleCoordinator(db);
  const telemetryStore = new AttemptTelemetryStore(db);
  const worker = new GenerationWorker(new MongoGenerationRepository(db), {
    run: async (input, config) => solveTimetable(input, config),
  }, {
    generationMaxTimeMs: options.generationMaxTimeMs,
    semesterMaxTimeMs: options.semesterMaxTimeMs,
    telemetryStore,
    // The solver must respect the physical theatre and lab room limits: all
    // semesters share one room inventory, combined lectures need a theatre,
    // and every LAB session needs its own laboratory room.
    loadTheatreCapacity: () => countActiveTheatres(db),
    loadLabCapacity: () => countActiveLabs(db),
    // Soft reference schedules (published baseline + up to 2 recent completed
    // drafts for the same term) for soft novelty scoring when enforceNovelty is off.
    loadReferenceSchedules: async (termId, excludeGenerationId) => {
      const refGens = await db
        .collection<GenerationDoc & Document>('generationSessions')
        .find({
          termId,
          _id: { $ne: excludeGenerationId },
          status: { $in: ['PUBLISHED', 'COMPLETED'] },
        })
        .sort({ status: -1, finishedAt: -1 })
        .limit(3)
        .toArray();
      const refs: PlacedSchedule[][] = [];
      for (const g of refGens) {
        const rows = (await db
          .collection('classSchedules')
          .find(scheduleFilterForGeneration(g))
          .toArray()) as unknown as PlacedSchedule[];
        if (rows.length > 0) refs.push(rows);
      }
      return refs;
    },
    // PHASE 29 — Complete history retrieval (deduplicated BEFORE any limit),
    // strict 8-step novelty gate, 16-attempt search, and atomic reservation.
    enforceNovelty: true,
    noveltyThresholdPercent: PRODUCTION_NOVELTY_THRESHOLD_PERCENT,
    noveltyMaxAttempts: 16,
    resolveConfigMeta: async (termId) => {
      const term = await db
        .collection<{ _id: string; academicYear?: number | string | null; examTypeId?: string | null }>('academicTerms')
        .findOne({ _id: termId });
      return {
        academicYear: term?.academicYear ?? null,
        examTypeId: term?.examTypeId ?? null,
      };
    },
    loadComparableHistory: async ({
      termId,
      excludeGenerationId,
      configFingerprint,
      inputFingerprint,
      expectedLegacyUniverse,
    }) =>
      loadComparableHistoryBatched(db, {
        termId,
        excludeGenerationId,
        configFingerprint,
        inputFingerprint,
        expectedLegacyUniverse,
      }),
    verifyNoveltyReadiness: async () => {
      const readiness = await verifyRequiredNoveltyIndexes(db);
      if (readiness.ok) return { ok: true };
      const parts: string[] = [];
      if (readiness.missing.length > 0) {
        parts.push(`missing=[${readiness.missing.join(', ')}]`);
      }
      if (readiness.incompatible.length > 0) {
        parts.push(
          `incompatible=[${readiness.incompatible.map((i) => `${i.collection}.${i.name}: ${i.reason}`).join('; ')}]`,
        );
      }
      return { ok: false, reason: parts.join(' | ') || 'novelty index readiness check failed' };
    },
    noveltyReservationStore: new MongoNoveltyReservationStore(db),
    // The worker emits its `timetable:event` (GENERATION_COMPLETED /
    // GENERATION_FAILED with diagnostics) here. The dispatcher wires this to
    // a collector so exactly one completion document exists per attempt.
    onEvent: options.onWorkerEvent,
    allocateRooms: async (rows) => {
      const result = await allocateRoomsForGeneration(db, rows);
      if (result.issues.length > 0) {
        // Surface the exact unallocated CMR/course rows; the worker fails the
        // generation rather than persisting a half-room timetable. Each issue
        // names the semester, the section(s) and the elective block, so the
        // operator can tell a mapping problem from a scheduling problem.
        throw new Error(
          `room_allocation_unallocated:${result.issues.length} :: ` +
            result.issues
              .map((issue) => {
                const row = rows[issue.rowIndex];
                const context = [
                  `sem=${row.semesterNo ?? row.semesterId ?? '-'}`,
                  `sections=${row.sectionIds.join('+')}`,
                  row.electiveGroup ? `elective=${row.electiveGroup}` : null,
                ]
                  .filter((part) => part !== null)
                  .join(' ');
                return `${issue.courseCode} [${context}]: ${issue.reason}`;
              })
              .join(' | '),
        );
      }
      return { rows: result.rows, report: result.report };
    },
  });

  return {
    jobs,
    worker,
    loadGeneration: (generationId) =>
      db
        .collection<GenerationDoc & Document>('generationSessions')
        .findOne({ _id: generationId }),
    loadSolverInput: ({ generationId, termId, scope }) =>
      loadSolverInput(db, { generationId, termId, scope }),
    parseScope: parseGenerationScope,
    demoteCompletedGeneration: (generationId, jobId) =>
      coordinator.demoteCompletedGeneration(generationId, jobId),
    workerId: options.workerId,
    // The solver blocks the event loop, so the job heartbeat cannot renew this
    // lease mid-solve. Cover the full configured solve window plus a margin.
    jobLeaseMs:
      options.jobLeaseMs ??
      Math.max(60_000, effectiveGenerationTimeoutMs(options.generationMaxTimeMs) + 60_000),
    heartbeatMs: options.heartbeatMs,
    onEvent: options.onEvent ?? defaultDispatcherObserver,
    requestedJob: options.requestedJob,
    authorizedOnly: options.authorizedOnly,
  };
}
