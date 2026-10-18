import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, badRequest, notFound } from '@/lib/route-helpers';
import {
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
 * Add section assignments to an existing combined class. Port of
 * `TeachingAssignmentGroupService.addMembers`.
 */
export async function POST(request: Request, { params }: Ctx) {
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
  if (assignmentIds.length === 0) return badRequest('Provide at least one assignment to add');

  const existing = group.members ?? [];
  const existingIds = new Set(existing.map((m) => m.assignmentId));
  const assignments = await collection<TeachingAssignmentRow>(COL.teachingAssignments)
    .find({ _id: { $in: [...new Set(assignmentIds)] } })
    .toArray();
  const byId = new Map(assignments.map((a) => [a._id, a]));

  for (const id of [...new Set(assignmentIds)]) {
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
    if (existingIds.has(id)) {
      return badRequest('Assignment is already in this combined class');
    }
    const inAnother = await groups.countDocuments({
      'members.assignmentId': id,
      _id: { $ne: groupId },
    });
    if (inAnother > 0) {
      return badRequest('Assignment is already part of another combined class');
    }
  }

  const ctx = await loadJoinContext({
    courseIds: [group.courseId],
    staffIds: [...existing.map((m) => m.staffId), ...assignments.map((a) => a.staffId)],
    sectionIds: [...existing.map((m) => m.sectionId), ...assignments.map((a) => a.sectionId)],
    termIds: [group.termId],
  });

  const added = [...new Set(assignmentIds)].map((id) =>
    groupMemberFromAssignment(byId.get(id)!, ctx)
  );

  const members = [...existing, ...added].sort((a, b) =>
    a.sectionName.localeCompare(b.sectionName)
  );
  await groups.updateOne({ _id: groupId }, { $set: { members } });
  return NextResponse.json<TeachingGroupResponse>(groupToDto({ ...group, members }, ctx));
}
