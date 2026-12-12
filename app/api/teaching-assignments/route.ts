import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, newId } from '@/lib/mongo';
import { unauth, badRequest } from '@/lib/route-helpers';
import {
  assignmentToDto,
  loadJoinContext,
  findCourse,
  ASSIGNMENT_STATUSES,
  requireHodOrAdmin,
  resolveBaseTermId,
  type TeachingAssignmentRow,
} from '@/lib/curriculum';
import type { AssignmentStatus, TeachingAssignmentResponse } from '@/components/shared/api';

/** TeachingAssignmentResponse[] — optional filters: termId, staffId, courseId, sectionId. */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const params = new URL(request.url).searchParams;
  const filter: Record<string, unknown> = {};
  for (const key of ['staffId', 'courseId', 'sectionId']) {
    const value = params.get(key);
    if (value) filter[key] = value;
  }

  const requestedTermId = params.get('termId');
  // An exam term owns no teaching data of its own; the assignments live in
  // the academic year's base term (the same fallback the generation input
  // loader applies).
  const termId = requestedTermId ? await resolveBaseTermId(requestedTermId) : null;
  if (termId) filter.termId = termId;

  const rows = await collection<TeachingAssignmentRow>(COL.teachingAssignments).find(filter).toArray();
  const ctx = await loadJoinContext({
    courseIds: rows.map((r) => r.courseId),
    staffIds: rows.map((r) => r.staffId),
    sectionIds: rows.map((r) => r.sectionId),
    termIds: rows.map((r) => r.termId),
  });
  const out: TeachingAssignmentResponse[] = rows
    .map((r) => assignmentToDto(r, ctx))
    .sort(
      (a, b) =>
        a.courseCode.localeCompare(b.courseCode) || a.sectionName.localeCompare(b.sectionName)
    ) as TeachingAssignmentResponse[];
  return NextResponse.json(out);
}

/** Assign a staff member to teach a course in a section. HOD of the unit (or admin) only. */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const courseId = typeof body?.courseId === 'string' ? body.courseId : '';
  const staffId = typeof body?.staffId === 'string' ? body.staffId : '';
  const sectionId = typeof body?.sectionId === 'string' ? body.sectionId : '';
  const termId = typeof body?.termId === 'string' ? body.termId : '';
  if (!courseId || !staffId || !sectionId || !termId) {
    return badRequest('courseId, staffId, sectionId and termId are required');
  }

  const rawStatus = typeof body?.assignmentStatus === 'string' ? body.assignmentStatus : 'PENDING';
  if (!ASSIGNMENT_STATUSES.has(rawStatus)) return badRequest(`Unknown assignmentStatus: ${rawStatus}`);
  const assignmentStatus = rawStatus as AssignmentStatus;

  const course = await findCourse(courseId);
  if (!course) return badRequest('Course not found');

  const guard = await requireHodOrAdmin(identity, course.unitId);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  const assignments = collection<TeachingAssignmentRow>(COL.teachingAssignments);
  // A cancelled assignment no longer holds the course+section slot, so only
  // active lifecycle rows block a new assignment. Different lecturers on the
  // same section for different courses are always allowed.
  const clash = await assignments.findOne({
    termId,
    courseId,
    sectionId,
    assignmentStatus: { $ne: 'CANCELLED' },
  });
  if (clash) {
    return NextResponse.json(
      { message: 'This course is already assigned to a section for the term' },
      { status: 409 }
    );
  }

  const ctx = await loadJoinContext({
    courseIds: [courseId],
    staffIds: [staffId],
    sectionIds: [sectionId],
    termIds: [termId],
  });
  const staff = ctx.staff.get(staffId);
  const section = ctx.sections.get(sectionId);

  const doc: TeachingAssignmentRow = {
    _id: newId(),
    courseId,
    courseCode: course.courseCode,
    courseName: course.courseName,
    staffId,
    staffNo: staff?.staffNo ?? '',
    sectionId,
    sectionName: section?.sectionName ?? '',
    termId,
    assignmentStatus,
    assignedAt: new Date(),
    assignedByStaffId:
      typeof body?.assignedByStaffId === 'string' ? body.assignedByStaffId : null,
  };
  await assignments.insertOne(doc);
  return NextResponse.json<TeachingAssignmentResponse>(assignmentToDto(doc, ctx), { status: 201 });
}
