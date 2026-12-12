import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { getDb } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';
import { publishGeneration, type PublishResult } from '@/lib/generation/publish-service';
import { emitTimetableEvent } from '@/lib/timetable-realtime';

type Ctx = { params: Promise<{ generationId: string }> };

function failureResponse(result: Extract<PublishResult, { ok: false }>) {
  const status =
    result.status === 'not_found'
      ? 404
      : result.status === 'forbidden'
        ? 403
        : result.status === 'validation_failed'
          ? 422
          : result.status === 'error'
            ? 500
            : 409;
  return NextResponse.json(
    {
      message: result.message,
      reason: result.status,
      ...(result.issues ? { issues: result.issues } : {}),
    },
    { status },
  );
}

/**
 * POST /api/generations/[generationId]/publish
 *
 * Publishes a COMPLETED, attempt-fenced draft after structural validation.
 * HOD (including lobby members) or system admin only.
 *
 * The route itself performs no solve and no mutation beyond delegating to the
 * publish service. A term-scoped lease prevents concurrent publishes; the
 * target status promotion is a single conditional generation write fenced on
 * the attempt id and the validated draft revision.
 */
export async function POST(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const guard = await requireHodOrAdmin(identity);
  if (!guard.ok) {
    return NextResponse.json({ message: guard.message }, { status: 403 });
  }

  const { generationId } = await params;
  const result = await publishGeneration(getDb(), {
    generationId,
    actor: {
      // The session role is the client role ('lecturer'); publish authorization
      // distinguishes an active HOD from an ordinary lecturer.
      role: guard.staff ? 'hod' : identity.role,
      staffId: guard.staff?._id ?? null,
    },
  });

  if (!result.ok) return failureResponse(result);

  // Stamp latest updater metadata without altering createdAt.
  const updaterName =
    guard.staff?.staffName || identity.name || identity.email || identity.userId;
  const updaterRole: 'hod' | 'admin' = guard.staff ? 'hod' : 'admin';
  await getDb()
    .collection('generationSessions')
    .updateOne(
      { _id: generationId as unknown as never },
      {
        $set: {
          updatedAt: result.publishedAt,
          updatedByStaffId: guard.staff?._id ?? identity.userId,
          updatedByRole: updaterRole,
          updatedByName: updaterName,
        },
      },
    );

  emitTimetableEvent({
    type: 'TIMETABLE_PUBLISHED',
    generationId: result.generationId,
    publishedAt: result.publishedAt.toISOString(),
    scheduleCount: result.confirmedSchedules,
  });

  return NextResponse.json({
    ok: true,
    generationId: result.generationId,
    status: 'PUBLISHED',
    publishedAt: result.publishedAt.toISOString(),
    alreadyPublished: result.alreadyPublished,
    confirmedSchedules: result.confirmedSchedules,
    demotedGenerations: result.demotedGenerations,
    completedLobbies: result.completedLobbies,
  });
}
