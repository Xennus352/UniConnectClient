import 'server-only';
import { NextResponse } from 'next/server';
import type { Document } from 'mongodb';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, getDb } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';
import type { GenerationDoc } from '@/lib/generation/worker';
import { MongoGenerationJobRepository } from '@/lib/generation/job-repository';
import { emitTimetableEvent } from '@/lib/timetable-realtime';

type Ctx = { params: Promise<{ generationId: string }> };

/**
 * POST /api/generations/[generationId]/cancel
 *
 * Cancels a queued or running generation. The generation document is flipped
 * out of GENERATING/PENDING in one conditional write, so any in-flight worker
 * loses its next fence. Active durable jobs are cancelled and linked lobbies
 * are closed. A PUBLISHED timetable can never be cancelled here.
 */
export async function POST(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const guard = await requireHodOrAdmin(identity);
  if (!guard.ok) {
    return NextResponse.json({ message: guard.message }, { status: 403 });
  }

  const { generationId } = await params;
  const generations = collection<GenerationDoc & Document>(COL.generationSessions);
  const generation = await generations.findOne({ _id: generationId });
  if (!generation) return notFound('Generation not found');

  if (generation.status === 'PUBLISHED') {
    return NextResponse.json(
      { message: 'A published timetable cannot be cancelled' },
      { status: 409 },
    );
  }
  if (generation.status !== 'PENDING' && generation.status !== 'GENERATING') {
    return NextResponse.json(
      { message: `Cannot cancel a generation in status '${generation.status}'` },
      { status: 409 },
    );
  }

  const now = new Date();
  const cancelled = await generations.findOneAndUpdate(
    {
      _id: generationId,
      status: { $in: ['PENDING', 'GENERATING'] },
    },
    {
      $set: {
        status: 'FAILED',
        persistenceStatus: 'FAILED',
        failureReport: 'Cancelled by user',
        lastError: 'Cancelled by user',
        finishedAt: now,
        persistenceCompletedAt: now,
        leaseExpiresAt: null,
        jobState: 'CANCELLED',
      },
    },
    { returnDocument: 'after' },
  );

  if (!cancelled) {
    return NextResponse.json(
      { message: 'Generation changed state before it could be cancelled; retry' },
      { status: 409 },
    );
  }

  const jobs = new MongoGenerationJobRepository(getDb());
  const cancelledJobs = await jobs.cancelActiveJobsForGeneration(
    generationId,
    'generation_cancelled_by_user',
    now,
  );
  await collection(COL.timetableLobbies).updateMany(
    { generationId, status: { $ne: 'CANCELLED' } },
    { $set: { status: 'CANCELLED', updatedAt: now } },
  );

  emitTimetableEvent({
    type: 'GENERATION_FAILED',
    generationId,
    reason: 'cancelled',
    cancelledByStaffId: guard.staff?._id ?? identity.userId,
  });

  return NextResponse.json({
    ok: true,
    generationId,
    status: 'FAILED',
    cancelledJobs,
  });
}
