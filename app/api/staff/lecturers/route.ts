import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import type { LecturerResponse, AssignedCourseResponse, SectionInfoResponse } from '@/components/shared/api';
import type { StaffRow, UserRow } from '@/lib/academic';
import { pickDefaultTerm } from '@/lib/terms';

interface PositionAssignmentRow {
  staffId?: string;
  positionName?: string;
  startDate?: string | Date | null;
  endDate?: string | Date | null;
}

interface TeachingAssignmentRow {
  _id: string;
  courseId?: string;
  courseCode?: string;
  courseName?: string;
  staffId?: string;
  sectionId?: string;
  sectionName?: string;
  termId?: string;
  semesterId?: string;
  semesterNo?: number;
}

interface CourseRow {
  _id: string;
  courseCode?: string;
  courseName?: string;
  semesterId?: string;
  semesterNo?: number;
}

interface UnitRow {
  _id: string;
  unitName?: string;
}

function day(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return value;
}

/**
 * LecturerResponse[] — staff holding an active LECTURER position (optionally
 * limited to the teaching assignments of `?termId=`, defaulting to the same
 * term timetable views open with: the newest ACTIVE regular term). Readable by
 * any authenticated role (people pickers).
 */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const url = new URL(request.url);
  const termIdParam = url.searchParams.get('termId');

  const terms = collection<{
    _id: string;
    status?: string | null;
    academicYear?: number | string | null;
    examTypeId?: string | null;
  }>(COL.academicTerms);
  let termId: string;
  if (termIdParam) {
    const term = await terms.findOne({ _id: termIdParam });
    if (!term) return notFound('Academic term not found');
    termId = term._id;
  } else {
    const termRows = await terms.find({}).toArray();
    const term = pickDefaultTerm(
      termRows.map((t) => ({
        termId: t._id,
        academicYear: Number(t.academicYear) || 0,
        status: t.status ?? 'ACTIVE',
        examTypeId: t.examTypeId ?? null,
      })),
    );
    if (!term) return notFound('No active academic term found');
    termId = term.termId;
  }

  const today = new Date().toISOString().slice(0, 10);

  const staffRows = await collection<StaffRow>(COL.staff).find({}).sort({ staffNo: 1 }).toArray();
  const userIds = [...new Set(staffRows.map((s) => s.userId).filter((id): id is string => !!id))];
  const unitIds = [...new Set(staffRows.map((s) => s.unitId).filter((id): id is string => !!id))];
  const staffIds = staffRows.map((s) => s._id);

  const [users, units, positionRows, teachingRows] = await Promise.all([
    userIds.length
      ? collection<UserRow>(COL.users).find({ _id: { $in: userIds } }, { projection: { passwordHash: 0 } }).toArray()
      : Promise.resolve([] as UserRow[]),
    unitIds.length
      ? collection<UnitRow>(COL.organizationalUnits).find({ _id: { $in: unitIds } }).toArray()
      : Promise.resolve([] as UnitRow[]),
    staffIds.length
      ? collection<PositionAssignmentRow>(COL.staffPositionAssignments).find({ staffId: { $in: staffIds } }).toArray()
      : Promise.resolve([] as PositionAssignmentRow[]),
    collection<TeachingAssignmentRow>(COL.teachingAssignments).find({ termId }).toArray(),
  ]);

  const userById = new Map(users.map((u) => [u._id, u]));
  const unitById = new Map(units.map((u) => [u._id, u]));

  const positionsByStaff = new Map<string, PositionAssignmentRow[]>();
  for (const pa of positionRows) {
    if (!pa.staffId) continue;
    const list = positionsByStaff.get(pa.staffId) ?? [];
    list.push(pa);
    positionsByStaff.set(pa.staffId, list);
  }

  const teachingByStaff = new Map<string, TeachingAssignmentRow[]>();
  for (const ta of teachingRows) {
    if (!ta.staffId) continue;
    const list = teachingByStaff.get(ta.staffId) ?? [];
    list.push(ta);
    teachingByStaff.set(ta.staffId, list);
  }

  const courseIds = [...new Set(teachingRows.map((ta) => ta.courseId).filter((id): id is string => !!id))];
  const courses = courseIds.length
    ? await collection<CourseRow>(COL.courses).find({ _id: { $in: courseIds } }).toArray()
    : [];
  const courseById = new Map(courses.map((c) => [c._id, c]));

  const out: LecturerResponse[] = [];
  for (const staff of staffRows) {
    const user = userById.get(staff.userId);
    if (!user || user.roleName !== 'STAFF') continue;

    const activePositions = (positionsByStaff.get(staff._id) ?? [])
      .filter((pa) => {
        const start = day(pa.startDate);
        const end = day(pa.endDate);
        if (start && start > today) return false;
        if (end && end < today) return false;
        return true;
      })
      .map((pa) => pa.positionName ?? '')
      .filter(Boolean);
    const positions =
      activePositions.length > 0
        ? [...new Set(activePositions)]
        : [...new Set(staff.positions ?? [])];
    if (!positions.some((p) => p.toUpperCase() === 'LECTURER')) continue;

    const byCourse = new Map<string, AssignedCourseResponse & { sectionIds: Set<string> }>();
    for (const ta of teachingByStaff.get(staff._id) ?? []) {
      const course = ta.courseId ? courseById.get(ta.courseId) : undefined;
      const courseId = ta.courseId ?? course?._id ?? ta.courseCode ?? '';
      if (!courseId) continue;
      let entry = byCourse.get(courseId);
      if (!entry) {
        entry = {
          courseId,
          courseCode: ta.courseCode ?? course?.courseCode ?? '',
          courseName: ta.courseName ?? course?.courseName ?? '',
          semesterId: course?.semesterId ?? ta.semesterId ?? '',
          semesterNo: course?.semesterNo ?? ta.semesterNo ?? 0,
          sections: [],
          sectionIds: new Set<string>(),
        };
        byCourse.set(courseId, entry);
      }
      const sectionId = ta.sectionId ?? '';
      const sectionName = ta.sectionName ?? '';
      if ((sectionId || sectionName) && !entry.sectionIds.has(sectionId || sectionName)) {
        entry.sectionIds.add(sectionId || sectionName);
        entry.sections.push({ sectionId, sectionName });
      }
    }

    const assignedCourses: AssignedCourseResponse[] = [...byCourse.values()]
      .map(({ sectionIds: _sectionIds, ...course }) => ({
        ...course,
        sections: course.sections
          .slice()
          .sort((a, b) => a.sectionName.localeCompare(b.sectionName)) as SectionInfoResponse[],
      }))
      .sort((a, b) => a.courseCode.localeCompare(b.courseCode));

    out.push({
      staffId: staff._id,
      staffNo: staff.staffNo,
      staffName: staff.staffName,
      email: user.email ?? '',
      phoneNo: staff.phoneNo ?? null,
      unitId: staff.unitId ?? '',
      unitName: staff.unitName ?? (staff.unitId ? unitById.get(staff.unitId)?.unitName ?? '' : ''),
      positions,
      courseCount: assignedCourses.length,
      assignedCourses,
    });
  }

  return NextResponse.json(out);
}
