import 'server-only';
import crypto from 'crypto';
import { ensureV2Indexes, v2Collection } from './db';
import {
  V2_COL,
  type V2GenerationFailure,
  type V2GenerationSession,
  type V2NoveltyReservation,
  type V2ScheduledSession,
  type V2SolverDiagnostics,
  type V2SolverOutcome,
  type V2ValidationIssue,
  type V2ValidationReport,
} from './types';

export interface PersistV2SuccessInput {
  generationId: string;
  semesterId: string;
  semesterNo: number;
  academicYearId: string;
  academicYearLabel: string;
  randomSeed: number;
  structuralIdentity: string;
  structuralEntries: string[];
  noveltyScore: number;
  isRegeneration: boolean;
  parentGenerationId: string | null;
  sessions: V2ScheduledSession[];
  validationReport: V2ValidationReport;
  distributionSummary?: V2GenerationSession['distributionSummary'];
  createdBy: string;
}

export async function loadPreviousV2NoveltyHistory(
  semesterId: string,
  academicYearId: string,
): Promise<Array<{ structuralIdentity: string; structuralEntries: string[] }>> {
  await ensureV2Indexes();
  const scopeKey = `${academicYearId}|${semesterId}`;
  const reservations = await v2Collection<V2NoveltyReservation>(V2_COL.noveltyReservations)
    .find({ scopeKey })
    .toArray();
  return reservations.map((r) => ({
    structuralIdentity: r.structuralIdentity,
    structuralEntries: r.structuralEntries,
  }));
}

/**
 * Persist a validated V2 timetable strictly into V2 collections in `uniconnect_clone`.
 * Never touches any V1 collection.
 */
export async function persistV2GenerationSuccess(
  input: PersistV2SuccessInput,
): Promise<V2GenerationSession> {
  await ensureV2Indexes();
  const nowIso = new Date().toISOString();
  const scopeKey = `${input.academicYearId}|${input.semesterId}`;

  // 1. Reserve V2 novelty identity first (unique index rejects concurrent exact duplicates)
  await v2Collection<V2NoveltyReservation>(V2_COL.noveltyReservations).insertOne({
    _id: `v2nov-${crypto.randomUUID()}`,
    generationVersion: 'V2',
    scopeKey,
    generationId: input.generationId,
    structuralIdentity: input.structuralIdentity,
    structuralEntries: input.structuralEntries,
    createdAt: nowIso,
  });

  // 2. Insert V2 generated schedule rows
  if (input.sessions.length > 0) {
    await v2Collection<V2ScheduledSession>(V2_COL.generatedSchedules).insertMany(input.sessions);
  }

  // 3. Insert V2 generation session metadata
  const sessionDoc: V2GenerationSession = {
    _id: input.generationId,
    generationVersion: 'V2',
    generationId: input.generationId,
    semesterId: input.semesterId,
    semesterNo: input.semesterNo,
    academicYearId: input.academicYearId,
    academicYearLabel: input.academicYearLabel,
    randomSeed: input.randomSeed,
    structuralIdentity: input.structuralIdentity,
    structuralEntries: input.structuralEntries,
    noveltyScore: input.noveltyScore,
    status: 'COMPLETED',
    isRegeneration: input.isRegeneration,
    parentGenerationId: input.parentGenerationId,
    scheduleCount: input.sessions.length,
    distributionSummary: input.distributionSummary,
    validationReport: input.validationReport,
    createdBy: input.createdBy,
    createdAt: nowIso,
  };
  await v2Collection<V2GenerationSession>(V2_COL.generationSessions).insertOne(sessionDoc);

  return sessionDoc;
}

/**
 * Phase 2.8 Atomic Multi-Semester Global Persistence:
 * - Strictly refuses SIMULATION_ONLY results (never mutates official DB for simulations).
 * - Persists all selected semesters together; if ANY insert throws, rolls back every
 *   generationSession, generatedSchedule, and noveltyReservation written in this batch
 *   so partial semester persistence is impossible.
 */
export async function persistV2GlobalGenerationAtomic(
  inputs: readonly PersistV2SuccessInput[],
  options: { simulationOnly?: boolean } = {},
): Promise<V2GenerationSession[]> {
  if (options.simulationOnly) {
    throw new Error('SIMULATION_ONLY_CANNOT_PERSIST: Simulation-only timetables cannot be persisted to official V2 collections.');
  }
  await ensureV2Indexes();

  const committedGenerationIds: string[] = [];
  const committedSessions: V2GenerationSession[] = [];

  try {
    for (const item of inputs) {
      committedGenerationIds.push(item.generationId);
      const doc = await persistV2GenerationSuccess(item);
      committedSessions.push(doc);
    }
    return committedSessions;
  } catch (err) {
    // Full compensating rollback of every record touched in this batch
    if (committedGenerationIds.length > 0) {
      await Promise.all([
        v2Collection<V2GenerationSession>(V2_COL.generationSessions).deleteMany({
          generationId: { $in: committedGenerationIds },
        }),
        v2Collection<V2ScheduledSession>(V2_COL.generatedSchedules).deleteMany({
          generationId: { $in: committedGenerationIds },
        }),
        v2Collection<V2NoveltyReservation>(V2_COL.noveltyReservations).deleteMany({
          generationId: { $in: committedGenerationIds },
        }),
      ]);
    }
    throw err;
  }
}

export async function persistV2GenerationFailure(input: {
  generationId: string;
  semesterId: string;
  academicYearId: string;
  randomSeed: number;
  outcome?: V2SolverOutcome;
  reasonCode: string;
  message: string;
  issues: V2ValidationIssue[];
  diagnostics?: V2SolverDiagnostics;
  createdBy: string;
}): Promise<V2GenerationFailure> {
  await ensureV2Indexes();
  const doc: V2GenerationFailure = {
    _id: `v2fail-${crypto.randomUUID()}`,
    generationVersion: 'V2',
    generationId: input.generationId,
    semesterId: input.semesterId,
    academicYearId: input.academicYearId,
    randomSeed: input.randomSeed,
    outcome: input.outcome,
    reasonCode: input.reasonCode,
    message: input.message,
    issues: input.issues,
    diagnostics: input.diagnostics,
    createdBy: input.createdBy,
    createdAt: new Date().toISOString(),
  };
  await v2Collection<V2GenerationFailure>(V2_COL.generationFailures).insertOne(doc);
  return doc;
}
