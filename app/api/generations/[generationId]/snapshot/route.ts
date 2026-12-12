import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, getDb } from '@/lib/mongo';
import { notFound } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';
import { loadSolverInput } from '@/lib/generation/input-loader';
import type { GenerationRow } from '@/lib/timetable';

/**
 * Consolidated snapshot route for a generation.
 *
 * Handles both:
 *   GET  /api/generations/[id]/snapshot            -> snapshot status
 *   POST /api/generations/[id]/snapshot            -> prepare solver input
 *
 * Phase 38 repair for P37-01. Next.js Turbopack dev does not match routes
 * nested two segments under a dynamic parameter
 * (`/api/generations/[id]/snapshot/prepare`), so `prepare` was previously a
 * separate directory under `snapshot/`. Consolidating into this single
 * route at one level under the dynamic segment makes it resolve in dev
 * while keeping the production build working identically. The URL base
 * `/snapshot` is preserved; only the prepare verb moves from
 * `POST /snapshot/prepare` to `POST /snapshot`.
 */
interface SnapshotDoc {
  generationId: string;
  snapshotId: string | null;
  status: 'SNAPSHOT_READY' | 'SNAPSHOT_ERROR' | 'SNAPSHOT_INVALID';
  generationStatus: string;
  sourceCounts?: {
    assignments: number;
    timeSlots: number;
    semesters: number;
    sections: number;
    requirementCourses: number;
    groupedClasses: number;
  };
  error?: string;
  preparedAt: string;
  createdAt?: Date;
}

type Ctx = { params: Promise<{ generationId: string }> };

async function requireAuthorized() {
  const identity = await getSessionIdentity();
  if (!identity) return null;
  const guard = await requireHodOrAdmin(identity);
  return guard.ok ? identity : null;
}

async function requirePrivileged() {
  const identity = await getSessionIdentity();
  if (!identity) {
    return { ok: false, response: NextResponse.json({ message: 'Not authenticated' }, { status: 401 }) };
  }
  const isAdmin = identity.role === 'admin';
  const hodOk = (await requireHodOrAdmin(identity)).ok;
  if (!isAdmin && !hodOk) {
    return { ok: false, response: NextResponse.json({ message: 'Forbidden' }, { status: 403 }) };
  }
  return { ok: true };
}

export async function GET(_request: Request, { params }: Ctx) {
  if (!(await requireAuthorized())) {
    return NextResponse.json({ message: 'Not authenticated' }, { status: 401 });
  }

  const { generationId } = await params;

  const generation = await collection<{ _id: string }>(COL.generationSessions).findOne({
    _id: generationId,
  });
  if (!generation) return notFound('Generation not found');

  const snapshot = await collection<{ snapshotId: string | null; status: string }>(
    COL.generationSnapshots,
  ).findOne({ generationId }, { projection: { snapshotId: 1, status: 1, _id: 0 } });

  if (!snapshot) {
    return NextResponse.json({
      generationId,
      snapshotId: null,
      status: 'SNAPSHOT_INVALID',
    });
  }

  return NextResponse.json({
    generationId,
    snapshotId: snapshot.snapshotId,
    status: snapshot.status,
  });
}

export async function POST(request: Request, { params }: Ctx) {
  if (!(await requireAuthorized())) {
    return NextResponse.json({ message: 'Not authenticated' }, { status: 401 });
  }

  const { generationId } = await params;

  const priv = await requirePrivileged();
  if (!priv.ok) return priv.response!;

  const generation = await collection<GenerationRow & { _id: string }>(
    COL.generationSessions,
  ).findOne({ _id: generationId });
  if (!generation) return notFound('Generation not found');

  // Idempotent reuse: a ready snapshot is never rebuilt.
  const existing = await collection<SnapshotDoc>(COL.generationSnapshots).findOne(
    { generationId, status: 'SNAPSHOT_READY' },
    { projection: { snapshotId: 1, status: 1 } },
  );
  if (existing?.snapshotId) {
    return NextResponse.json({ snapshotId: existing.snapshotId, status: 'SNAPSHOT_READY', reused: true });
  }

  try {
    const input = await loadSolverInput(getDb(), {
      generationId,
      termId: generation.termId,
      scope: null,
    });

    const snapshotId = `snap-${generationId}`;

    await collection<SnapshotDoc>(COL.generationSnapshots).updateOne(
      { generationId },
      {
        $set: {
          generationId,
          snapshotId,
          status: 'SNAPSHOT_READY',
          generationStatus: generation.status,
          sourceCounts: {
            assignments: input.assignments.length,
            timeSlots: input.timeSlots.length,
            semesters: input.semesters.size,
            sections: input.sections.size,
            requirementCourses: input.requirementsByCourse.size,
            groupedClasses: input.groupMembersByGroup.size,
          },
          error: undefined,
          preparedAt: new Date().toISOString(),
        },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true },
    );

    return NextResponse.json({ snapshotId, status: 'SNAPSHOT_READY' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await collection<SnapshotDoc>(COL.generationSnapshots)
      .updateOne(
        { generationId },
        {
          $set: {
            generationId,
            snapshotId: null,
            status: 'SNAPSHOT_ERROR',
            generationStatus: generation.status,
            error: message,
            preparedAt: new Date().toISOString(),
          },
        },
        { upsert: true },
      )
      .catch(() => undefined);

    return NextResponse.json(
      {
        generationId,
        snapshotId: null,
        status: 'SNAPSHOT_ERROR',
        message: `Could not prepare timetable data: ${message}`,
      },
      { status: 422 },
    );
  }
}
