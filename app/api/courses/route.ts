import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, newId } from '@/lib/mongo';
import { unauth, badRequest } from '@/lib/route-helpers';
import {
  courseToDto,
  parseCourseInput,
  courseDisplayRefs,
  requireHodOrAdmin,
  type CourseRow,
} from '@/lib/curriculum';
import type { CourseRecord } from '@/components/shared/api';

/** CourseRecord[] — optional filters: unitId, majorId, semesterId. */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const params = new URL(request.url).searchParams;
  const filter: Record<string, unknown> = {};
  for (const key of ['unitId', 'majorId', 'semesterId']) {
    const value = params.get(key);
    if (value) filter[key] = value;
  }

  const rows = await collection<CourseRow>(COL.courses)
    .find(filter)
    .sort({ semesterNo: 1, displayOrder: 1, courseCode: 1 })
    .toArray();
  return NextResponse.json(rows.map(courseToDto));
}

/** Create a course. HOD of the owning unit (or admin) only. */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const parsed = parseCourseInput(await request.json().catch(() => null));
  if (!parsed.ok) return badRequest(parsed.message);
  const input = parsed.value;

  const guard = await requireHodOrAdmin(identity, input.unitId);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  const courses = collection<CourseRow>(COL.courses);
  const clash = await courses.findOne({ courseCode: input.courseCode });
  if (clash) {
    return NextResponse.json(
      { message: `Course ${input.courseCode} already exists` },
      { status: 409 }
    );
  }

  const refs = await courseDisplayRefs(input.unitId, input.majorId, input.semesterId);
  const now = new Date();
  const doc: CourseRow = {
    _id: newId(),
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
    createdAt: now,
    updatedAt: now,
  };

  try {
    await courses.insertOne(doc);
  } catch (err) {
    if ((err as { code?: number })?.code === 11000) {
      return NextResponse.json({ message: `Course ${input.courseCode} already exists` }, { status: 409 });
    }
    throw err;
  }
  return NextResponse.json<CourseRecord>(courseToDto(doc), { status: 201 });
}
