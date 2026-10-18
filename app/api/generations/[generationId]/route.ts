import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';
import { generationToDto, loadStaffNos, type GenerationRow } from '@/lib/timetable';
import type { GenerationSessionResponse } from '@/components/shared/api';

interface TermRow {
  _id: string;
  academicYear?: number | string | null;
}

type Ctx = { params: Promise<{ generationId: string }> };

async function loadAndMap(generation: GenerationRow): Promise<GenerationSessionResponse> {
  const [staffNos, terms] = await Promise.all([
    loadStaffNos([generation.generatedByStaffId]),
    collection<TermRow>(COL.academicTerms).find({}).toArray(),
  ]);
  return generationToDto(
    generation,
    staffNos.get(generation.generatedByStaffId) ?? '',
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

  const scheduleIds = await collection<{ _id: string }>(COL.classSchedules)
    .find({ generationId }, { projection: { _id: 1 } })
    .toArray();

  const attendanceCount = await collection(COL.attendance).countDocuments({
    $or: [
      { generationId },
      ...(scheduleIds.length ? [{ scheduleId: { $in: scheduleIds.map((s) => s._id) } }] : []),
    ],
  });
  if (attendanceCount > 0) {
    return NextResponse.json(
      {
        message:
          'This timetable already has attendance records; deleting it would erase historical ' +
          'attendance. Keep it or cancel it instead.',
      },
      { status: 409 }
    );
  }

  await Promise.all([
    collection(COL.classSchedules).deleteMany({ generationId }),
    collection(COL.classSessions).deleteMany({ generationId }),
    collection(COL.timetableLocks).deleteMany({ generationId }),
    collection(COL.generationSnapshots).deleteMany({ generationId }),
    collection(COL.timetableLobbies).updateMany(
      { generationId },
      { $set: { status: 'CANCELLED' } }
    ),
  ]);
  await generations.deleteOne({ _id: generationId });
  return new NextResponse(null, { status: 204 });
}
