import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound, badRequest } from '@/lib/route-helpers';
import {
  ASSIGNMENT_STATUSES,
  assignmentToDto,
  findCourse,
  loadJoinContext,
  requireHodOrAdmin,
  type TeachingAssignmentRow,
} from '@/lib/curriculum';
import type { AssignmentStatus, TeachingAssignmentResponse } from '@/components/shared/api';

type Ctx = { params: Promise<{ assignmentId: string }> };

/**
 * Update/reassign a teaching assignment's lecturer or status.
 * HOD of the course's unit or system admin (any faculty/department) only.
 */
export async function PATCH(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { assignmentId } = await params;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return badRequest('Invalid JSON body');

  const assignments = collection<TeachingAssignmentRow>(COL.teachingAssignments);
  const existing = await assignments.findOne({ _id: assignmentId });
  if (!existing) return notFound('Teaching assignment not found');

  const course = await findCourse(existing.courseId);
  const guard = await requireHodOrAdmin(identity, course?.unitId ?? null);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  const nextStaffId = typeof body.staffId === 'string' && body.staffId.trim() ? body.staffId.trim() : existing.staffId;
  const rawStatus =
    typeof body.assignmentStatus === 'string'
      ? body.assignmentStatus
      : (existing.assignmentStatus ?? 'ACTIVE');
  if (!ASSIGNMENT_STATUSES.has(rawStatus)) return badRequest(`Unknown assignmentStatus: ${rawStatus}`);
  const nextStatus = rawStatus as AssignmentStatus;

  const ctx = await loadJoinContext({
    courseIds: [existing.courseId],
    staffIds: [nextStaffId],
    sectionIds: [existing.sectionId],
    termIds: [existing.termId],
  });
  const staff = ctx.staff.get(nextStaffId);
  if (!staff) return badRequest('Selected lecturer not found');

  await assignments.updateOne(
    { _id: assignmentId },
    {
      $set: {
        staffId: nextStaffId,
        staffNo: staff.staffNo ?? '',
        assignmentStatus: nextStatus,
      },
    },
  );

  const updated: TeachingAssignmentRow = {
    ...existing,
    staffId: nextStaffId,
    staffNo: staff.staffNo ?? '',
    assignmentStatus: nextStatus,
  };
  return NextResponse.json<TeachingAssignmentResponse>(assignmentToDto(updated, ctx));
}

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
    // The legacy member shape stores the bare assignment id, so both forms
    // have to be matched.
    collection(COL.teachingAssignmentGroups).countDocuments({
      $or: [{ 'members.assignmentId': assignmentId }, { members: assignmentId }],
    }),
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
