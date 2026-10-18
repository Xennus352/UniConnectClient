import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { findCourse, requireHodOrAdmin, type TeachingGroupRow } from '@/lib/curriculum';

type Ctx = { params: Promise<{ groupId: string }> };

/**
 * Delete a combined class. HOD of the course's unit (or admin) only. Refused
 * while a timetable still references it (port of the Spring business rule).
 */
export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { groupId } = await params;
  const groups = collection<TeachingGroupRow>(COL.teachingAssignmentGroups);
  const group = await groups.findOne({ _id: groupId });
  if (!group) return notFound('Teaching group not found');

  const course = await findCourse(group.courseId);
  const guard = await requireHodOrAdmin(identity, course?.unitId ?? null);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  const used = await collection(COL.classSchedules).countDocuments({ teachingGroupId: groupId });
  if (used > 0) {
    return NextResponse.json(
      {
        message:
          'This combined class is already used by a timetable. Delete or regenerate the ' +
          'timetable first before removing the combined class.',
      },
      { status: 409 }
    );
  }

  await groups.deleteOne({ _id: groupId });
  return new NextResponse(null, { status: 204 });
}
