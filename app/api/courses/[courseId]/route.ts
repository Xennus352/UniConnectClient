import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, badRequest, notFound } from '@/lib/route-helpers';
import {
  courseToDto,
  parseCourseInput,
  courseDisplayRefs,
  requireHodOrAdmin,
  type CourseRow,
} from '@/lib/curriculum';
import type { CourseRecord } from '@/components/shared/api';

type Ctx = { params: Promise<{ courseId: string }> };

/** CourseRecord of one course. */
export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { courseId } = await params;
  const course = await collection<CourseRow>(COL.courses).findOne({ _id: courseId });
  if (!course) return notFound('Course not found');
  return NextResponse.json<CourseRecord>(courseToDto(course));
}

/** Update a course. HOD of the owning unit (or admin) only. */
export async function PUT(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { courseId } = await params;
  const courses = collection<CourseRow>(COL.courses);
  const existing = await courses.findOne({ _id: courseId });
  if (!existing) return notFound('Course not found');

  const parsed = parseCourseInput(await request.json().catch(() => null));
  if (!parsed.ok) return badRequest(parsed.message);
  const input = parsed.value;

  // Guard against both the current and the target unit (a course can move units).
  const guard = await requireHodOrAdmin(identity, input.unitId);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });
  if (input.unitId !== existing.unitId) {
    const guardOld = await requireHodOrAdmin(identity, existing.unitId);
    if (!guardOld.ok) return NextResponse.json({ message: guardOld.message }, { status: 403 });
  }

  const clash = await courses.findOne({ _id: { $ne: courseId }, courseCode: input.courseCode });
  if (clash) {
    return NextResponse.json({ message: `Course ${input.courseCode} already exists` }, { status: 409 });
  }

  const refs = await courseDisplayRefs(input.unitId, input.majorId, input.semesterId);
  const update = {
    unitId: input.unitId,
    unitCode: refs.unitCode,
    courseCode: input.courseCode,
    courseName: input.courseName,
    creditUnit: input.creditUnit,
    majorId: input.majorId,
    majorCode: refs.majorCode,
    semesterId: input.semesterId ?? '',
    semesterNo: refs.semesterNo,
    isRequired: input.isRequired,
    displayOrder: input.displayOrder,
    updatedAt: new Date(),
  };
  await courses.updateOne({ _id: courseId }, { $set: update });
  return NextResponse.json<CourseRecord>(courseToDto({ ...existing, ...update }));
}

/**
 * Delete a course. Refused while meeting requirements or teaching assignments
 * still reference it — deleting would orphan schedules and the generation scope.
 */
export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { courseId } = await params;
  const courses = collection<CourseRow>(COL.courses);
  const course = await courses.findOne({ _id: courseId });
  if (!course) return notFound('Course not found');

  const guard = await requireHodOrAdmin(identity, course.unitId);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  const [requirements, assignments, groups] = await Promise.all([
    collection(COL.courseMeetingRequirements).countDocuments({ courseId }),
    collection(COL.teachingAssignments).countDocuments({ courseId }),
    collection(COL.teachingAssignmentGroups).countDocuments({ courseId }),
  ]);
  if (requirements + assignments + groups > 0) {
    return NextResponse.json(
      {
        message:
          `Course ${course.courseCode} is still referenced by ${requirements} meeting requirement(s), ` +
          `${assignments} teaching assignment(s) and ${groups} teaching group(s) — remove those first`,
      },
      { status: 409 }
    );
  }

  await courses.deleteOne({ _id: courseId });
  return new NextResponse(null, { status: 204 });
}
