import 'server-only';
import { NextResponse } from 'next/server';
import type { Document } from 'mongodb';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';
import type { AttemptTelemetryRecord } from '@/lib/generation/attempt-telemetry';

type Ctx = { params: Promise<{ generationId: string }> };

/** Collections that hold attempt telemetry, by convention. */
const TELEMETRY_COLLECTION = 'generationAttemptTelemetry';
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;

/**
 * GET /api/generations/[generationId]/telemetry
 *
 * Narrowly scoped, read-only attempt telemetry for a generation. HOD/Admin
 * only (same authorization class as publish/generate). Returns the attempt
 * telemetry records for the generation, newest first; `?attemptId=` restricts
 * to one attempt; `?limit=` caps the page (1..20, default 5).
 *
 * Telemetry is diagnostic metadata (durations, node counts, outcome flags) —
 * no personal data. Empty/missing telemetry is reported as 200 with an empty
 * list, never as an error.
 */
export async function GET(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const guard = await requireHodOrAdmin(identity);
  if (!guard.ok) {
    return NextResponse.json({ message: guard.message }, { status: 403 });
  }

  const { generationId } = await params;

  // Confirm the generation exists (keeps the endpoint scoped and avoids
  // disclosing telemetry for arbitrary identifiers).
  const generation = await collection<{ _id: string }>(COL.generationSessions).findOne(
    { _id: generationId },
    { projection: { _id: 1 } },
  );
  if (!generation) return notFound('Generation not found');

  const url = new URL(request.url);
  const attemptIdParam = url.searchParams.get('attemptId');
  const limitParam = url.searchParams.get('limit');

  let limit = DEFAULT_LIMIT;
  if (limitParam !== null) {
    const parsed = Number(limitParam);
    if (!Number.isInteger(parsed) || parsed < 1) {
      return NextResponse.json({ message: 'limit must be a positive integer' }, { status: 400 });
    }
    limit = Math.min(MAX_LIMIT, parsed);
  }

  const query: Record<string, unknown> = { generationId };
  if (attemptIdParam !== null) {
    if (attemptIdParam.trim().length === 0) {
      return NextResponse.json({ message: 'attemptId must not be empty' }, { status: 400 });
    }
    query['attemptId'] = attemptIdParam;
  }

  const records = await collection<Document & AttemptTelemetryRecord>(TELEMETRY_COLLECTION)
    .find(query)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit)
    .toArray();

  return NextResponse.json({
    generationId,
    attemptCount: records.length,
    attempts: records.map((record) => ({
      telemetryVersion: record.telemetryVersion,
      attemptId: record.attemptId ?? null,
      jobId: record.jobId ?? null,
      outcome: record.outcome,
      termination: record.termination,
      outcomeReason: record.outcomeReason ?? null,
      createdAt: record.createdAt,
      finishedAt: record.finishedAt,
      totalAttemptMs: record.totalAttemptMs,
      budgets: record.budgets,
      solverDurationMs: record.solverDurationMs,
      roomAllocationDurationMs: record.roomAllocationDurationMs,
      integrityPrePersistDurationMs: record.integrityPrePersistDurationMs,
      integrityPrePromotionDurationMs: record.integrityPrePromotionDurationMs,
      persistenceDurationMs: record.persistenceDurationMs,
      promotionDurationMs: record.promotionDurationMs,
      queueWaitMs: record.queueWaitMs,
      diagnostics: record.diagnostics ?? null,
      semesterTimings: record.semesterTimings ?? null,
      integrity: record.integrity,
      rooms: record.rooms,
      persistence: record.persistence,
    })),
  });
}
