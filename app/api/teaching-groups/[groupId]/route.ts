import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, badRequest, notFound } from '@/lib/route-helpers';
import {
  buildGroupName,
  findCourse,
  groupMemberFromAssignment,
  groupToDto,
  loadJoinContext,
  requireHodOrAdmin,
  type TeachingAssignmentRow,
  type TeachingGroupRow,
} from '@/lib/curriculum';
import type { TeachingGroupResponse } from '@/components/shared/api';

type Ctx = { params: Promise<{ groupId: string }> };

/**
 * Edit an existing combined class's section assignments (add/remove/replace
 * sections). Admin may edit any faculty's combined class; HOD may edit only
 * combined classes belonging to their own faculty/unit.
 */
export async function PATCH(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { groupId } = await params;
  const groups = collection<TeachingGroupRow>(COL.teachingAssignmentGroups);
  const group = await groups.findOne({ _id: groupId });
  if (!group) return notFound('Teaching group not found');

  const course = await findCourse(group.courseId);
  if (!course) return notFound('Course not found');

  const guard = await requireHodOrAdmin(identity, course.unitId);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const assignmentIds = Array.isArray(body?.assignmentIds)
    ? (body!.assignmentIds as unknown[]).filter((id): id is string => typeof id === 'string')
    : [];

  if (assignmentIds.length < 2) {
    return badRequest('A combined class needs at least two section assignments');
  }
  if (new Set(assignmentIds).size !== assignmentIds.length) {
    return badRequest('Duplicate assignment id in the request');
  }

  const assignments = await collection<TeachingAssignmentRow>(COL.teachingAssignments)
    .find({ _id: { $in: assignmentIds } })
    .toArray();
  const byId = new Map(assignments.map((a) => [a._id, a]));

  for (const id of assignmentIds) {
    const assignment = byId.get(id);
    if (!assignment) return notFound(`Teaching assignment not found: ${id}`);
    if (assignment.assignmentStatus === 'CANCELLED') {
      return badRequest('A cancelled assignment cannot be part of a combined class');
    }
    if (assignment.termId !== group.termId) {
      return badRequest('All assignments of a combined class must belong to the same term');
    }
    if (assignment.courseId !== group.courseId) {
      return badRequest('All assignments of a combined class must be for the same course');
    }
    const inAnother = await groups.countDocuments({
      _id: { $ne: groupId },
      $or: [{ 'members.assignmentId': id }, { members: id }],
    });
    if (inAnother > 0) {
      return badRequest('Assignment is already part of another combined class');
    }
  }

  const ordered = assignmentIds.map((id) => byId.get(id)!);
  const ctx = await loadJoinContext({
    courseIds: [group.courseId],
    staffIds: ordered.map((a) => a.staffId),
    sectionIds: ordered.map((a) => a.sectionId),
    termIds: [group.termId],
  });

  const sectionNames = ordered.map(
    (a) => ctx.sections.get(a.sectionId)?.sectionName ?? a.sectionName ?? '',
  );
  if (new Set(sectionNames.filter(Boolean)).size < 2) {
    return badRequest('A combined class must span at least two different sections');
  }

  const members = ordered
    .map((a) => groupMemberFromAssignment(a, ctx))
    .sort((a, b) => a.sectionName.localeCompare(b.sectionName));
  const groupName = buildGroupName(course.courseCode, sectionNames);

  await groups.updateOne({ _id: groupId }, { $set: { members, groupName } });
  return NextResponse.json<TeachingGroupResponse>(
    groupToDto({ ...group, members, groupName }, ctx),
  );
}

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
