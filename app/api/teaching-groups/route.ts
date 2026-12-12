import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, newId } from '@/lib/mongo';
import { unauth, badRequest, notFound } from '@/lib/route-helpers';
import {
  buildGroupName,
  findCourse,
  groupMemberAssignmentIds,
  groupMemberFromAssignment,
  groupToDto,
  loadJoinContext,
  requireHodOrAdmin,
  resolveBaseTermId,
  type TeachingAssignmentRow,
  type TeachingGroupMemberRow,
  type TeachingGroupRow,
} from '@/lib/curriculum';
import type { TeachingGroupResponse } from '@/components/shared/api';

/** TeachingGroupResponse[] — optional termId filter. */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const requestedTermId = new URL(request.url).searchParams.get('termId');
  // An exam term owns no teaching data of its own; the combined classes live
  // in the academic year's base term (the same fallback the generation input
  // loader applies to teaching assignments).
  const termId = requestedTermId ? await resolveBaseTermId(requestedTermId) : null;
  const groups = await collection<TeachingGroupRow>(COL.teachingAssignmentGroups)
    .find(termId ? { termId } : {})
    .toArray();

  // `assignmentIds` resolves legacy groups whose `members[]` holds bare
  // teaching-assignment ids instead of the denormalized member objects.
  const ctx = await loadJoinContext({
    courseIds: groups.map((g) => g.courseId),
    assignmentIds: groups.flatMap((g) => groupMemberAssignmentIds(g)),
    staffIds: groups.flatMap((g) =>
      (g.members ?? [])
        .filter((m): m is TeachingGroupMemberRow => typeof m !== 'string')
        .map((m) => m.staffId)
    ),
    sectionIds: groups.flatMap((g) =>
      (g.members ?? [])
        .filter((m): m is TeachingGroupMemberRow => typeof m !== 'string')
        .map((m) => m.sectionId)
    ),
    termIds: groups.map((g) => g.termId),
  });
  const out: TeachingGroupResponse[] = groups.map((g) => groupToDto(g, ctx));
  return NextResponse.json(out);
}

/**
 * Combine two or more section assignments into one taught-to class. HOD of the
 * course's unit (or admin) only. Port of `TeachingAssignmentGroupService.create`.
 */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const termId = typeof body?.termId === 'string' ? body.termId : '';
  const courseId = typeof body?.courseId === 'string' ? body.courseId : '';
  const assignmentIds = Array.isArray(body?.assignmentIds)
    ? (body!.assignmentIds as unknown[]).filter((id): id is string => typeof id === 'string')
    : [];

  if (!termId || !courseId) return badRequest('termId and courseId are required');
  if (assignmentIds.length < 2) {
    return badRequest('A combined class needs at least two section assignments');
  }
  if (new Set(assignmentIds).size !== assignmentIds.length) {
    return badRequest('Duplicate assignment id in the request');
  }

  const course = await findCourse(courseId);
  if (!course) return notFound('Course not found');

  const guard = await requireHodOrAdmin(identity, course.unitId);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  const groups = collection<TeachingGroupRow>(COL.teachingAssignmentGroups);
  const existingGroup = await groups.findOne({ termId, courseId });
  if (existingGroup) {
    return NextResponse.json(
      { message: 'A combined class already exists for this course in the given term' },
      { status: 409 }
    );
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
    if (assignment.termId !== termId) {
      return badRequest('All assignments of a combined class must belong to the same term');
    }
    if (assignment.courseId !== courseId) {
      return badRequest('All assignments of a combined class must be for the same course');
    }
    // The legacy member shape stores the bare assignment id, so both forms
    // have to be matched.
    const inAnother = await groups.countDocuments({
      $or: [{ 'members.assignmentId': id }, { members: id }],
    });
    if (inAnother > 0) {
      return badRequest('Assignment is already part of another combined class');
    }
  }

  const ordered = assignmentIds.map((id) => byId.get(id)!);
  const ctx = await loadJoinContext({
    courseIds: [courseId],
    staffIds: ordered.map((a) => a.staffId),
    sectionIds: ordered.map((a) => a.sectionId),
    termIds: [termId],
  });

  const sectionNames = ordered.map(
    (a) => ctx.sections.get(a.sectionId)?.sectionName ?? a.sectionName ?? ''
  );
  if (new Set(sectionNames.filter(Boolean)).size < 2) {
    return badRequest('A combined class must span at least two different sections');
  }

  const doc: TeachingGroupRow = {
    _id: newId(),
    termId,
    courseId,
    courseCode: course.courseCode,
    courseName: course.courseName,
    semesterNo: course.semesterNo ?? 0,
    groupName: buildGroupName(course.courseCode, sectionNames),
    createdAt: new Date(),
    members: ordered
      .map((a) => groupMemberFromAssignment(a, ctx))
      .sort((a, b) => a.sectionName.localeCompare(b.sectionName)),
  };
  await groups.insertOne(doc);
  return NextResponse.json<TeachingGroupResponse>(groupToDto(doc, ctx), { status: 201 });
}
