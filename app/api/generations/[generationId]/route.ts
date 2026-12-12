import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, getDb } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';
import { generationToDto, loadGenerationInitiatorInfo, type GenerationRow } from '@/lib/timetable';
import { withGenerationMutation } from '@/lib/generation/mutation-lease';
import type { GenerationSessionResponse } from '@/components/shared/api';

interface TermRow {
  _id: string;
  academicYear?: number | string | null;
  examTypeId?: string | null;
}

type Ctx = { params: Promise<{ generationId: string }> };

async function loadAndMap(generation: GenerationRow): Promise<GenerationSessionResponse> {
  const [initiatorInfo, terms] = await Promise.all([
    loadGenerationInitiatorInfo(generation),
    collection<TermRow>(COL.academicTerms).find({}).toArray(),
  ]);
  return generationToDto(
    generation,
    initiatorInfo,
    new Map(terms.map((t) => [t._id, t]))
  );
}

/** GenerationSessionResponse of one generation. */
export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { generationId } = await params;
  const generation = await collection<GenerationRow>(COL.generationSessions).findOne({
    _id: generationId,
  });
  if (!generation) return notFound('Generation not found');
  return NextResponse.json(await loadAndMap(generation));
}

/**
 * Delete a generation and its schedules. HOD (or admin) only. Refused while
 * attendance records reference it — port of the Spring `delete` rule.
 */
export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { generationId } = await params;
  const generations = collection<GenerationRow>(COL.generationSessions);
  const generation = await generations.findOne({ _id: generationId });
  if (!generation) return notFound('Generation not found');

  const guard = await requireHodOrAdmin(identity);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  if (generation.status === 'PUBLISHED') {
    return NextResponse.json(
      { message: 'A published timetable cannot be deleted; cancel or supersede it instead' },
      { status: 409 },
    );
  }
  if (generation.status === 'GENERATING') {
    return NextResponse.json(
      { message: 'A running generation cannot be deleted; cancel it first' },
      { status: 409 },
    );
  }

  // Deleting the generation also deletes schedule rows. It must own the same
  // generation lease as manual edits so it cannot race a publish.
  const mutation = await withGenerationMutation(
    getDb(),
    { generationId, kind: 'DELETE' },
    async (lease) => {
      if (lease.generation.status === 'PUBLISHED') {
        return { kind: 'published' as const };
      }

      const scheduleIds = await collection<{ _id: string }>(COL.classSchedules)
        .find({ generationId }, { projection: { _id: 1 } })
        .toArray();

      const attendanceCount = await collection(COL.attendance).countDocuments({
        $or: [
          { generationId },
          ...(scheduleIds.length ? [{ scheduleId: { $in: scheduleIds.map((s) => s._id) } }] : []),
        ],
      });
      if (attendanceCount > 0) return { kind: 'attendance' as const };

      // Remove the generation document first, fenced on this exact lease. Once
      // it is gone, no publish/edit can acquire a new lease for this generation,
      // so the remaining child-collection cleanup cannot race a new owner. The
      // wrapper will report `fence_lost` because its final ownership read can no
      // longer see the generation; the route treats an absent generation as a
      // successful idempotent delete below.
      const deletedGeneration = await generations.deleteOne({
        _id: generationId,
        mutationLeaseOwner: lease.token,
        mutationFence: lease.fence,
        status: { $nin: ['PUBLISHED', 'GENERATING'] },
      });
      if (deletedGeneration.deletedCount !== 1) {
        throw new Error('generation_mutation_fence_lost');
      }

      await Promise.all([
        collection(COL.classSchedules).deleteMany({ generationId }),
        collection(COL.classSessions).deleteMany({ generationId }),
        collection(COL.timetableLocks).deleteMany({ generationId }),
        collection(COL.generationSnapshots).deleteMany({ generationId }),
        collection(COL.timetableLobbies).updateMany(
          { generationId },
          { $set: { status: 'CANCELLED' } },
        ),
      ]);
      return { kind: 'ok' as const };
    },
  );

  if (!mutation.ok) {
    if (mutation.reason === 'not_found') return notFound('Generation not found');
    if (mutation.reason === 'fence_lost') {
      // The generation was deleted by this request before the wrapper's final
      // ownership read, or another owner deleted it first. Either way the desired
      // postcondition is already true.
      const stillExists = await generations.findOne(
        { _id: generationId },
        { projection: { _id: 1 } },
      );
      if (!stillExists) return new NextResponse(null, { status: 204 });
    }
    return NextResponse.json(
      {
        message:
          mutation.reason === 'fence_lost' || mutation.reason === 'locked'
            ? 'The timetable is being changed by another operation; retry'
            : `Generation cannot be deleted in status '${mutation.currentStatus ?? 'unknown'}'`,
      },
      { status: 409 },
    );
  }
  if (mutation.value.kind === 'published') {
    return NextResponse.json(
      { message: 'A published timetable cannot be deleted; cancel or supersede it instead' },
      { status: 409 },
    );
  }
  if (mutation.value.kind === 'attendance') {
    return NextResponse.json(
      {
        message:
          'This timetable already has attendance records; deleting it would erase historical ' +
          'attendance. Keep it or cancel it instead.',
      },
      { status: 409 },
    );
  }

  return new NextResponse(null, { status: 204 });
}
