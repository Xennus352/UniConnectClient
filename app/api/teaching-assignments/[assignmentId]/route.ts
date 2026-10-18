import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { findCourse, requireHodOrAdmin, type TeachingAssignmentRow } from '@/lib/curriculum';

type Ctx = { params: Promise<{ assignmentId: string }> };

/**
 * Remove a teaching assignment. Refused while combined teaching groups or
 * generated schedules still reference it.
 */
export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { assignmentId } = await params;
  const assignments = collection<TeachingAssignmentRow>(COL.teachingAssignments);
  const assignment = await assignments.findOne({ _id: assignmentId });
  if (!assignment) return notFound('Teaching assignment not found');

  const course = await findCourse(assignment.courseId);
  const guard = await requireHodOrAdmin(identity, course?.unitId ?? null);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  const [groups, schedules] = await Promise.all([
    collection(COL.teachingAssignmentGroups).countDocuments({ 'members.assignmentId': assignmentId }),
    collection(COL.classSchedules).countDocuments({ teachingAssignmentId: assignmentId }),
  ]);
  if (groups + schedules > 0) {
    return NextResponse.json(
      {
        message:
          `This assignment is used by ${groups} teaching group(s) and ${schedules} schedule(s) — remove those first`,
      },
      { status: 409 }
    );
  }

  await assignments.deleteOne({ _id: assignmentId });
  return new NextResponse(null, { status: 204 });
}
