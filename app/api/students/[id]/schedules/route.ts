import 'server-only';
import { NextResponse } from 'next/server';
import type { Filter } from 'mongodb';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, forbidden, notFound } from '@/lib/route-helpers';
import { isStaffRole } from '@/lib/academic';
import { scheduleFilterForGeneration } from '@/lib/generation/read-scope';
import { loadSlotTimes, scheduleToDto, type ClassScheduleRow } from '@/lib/timetable';
import type { ScheduleResponse } from '@/components/shared/api';

type StudentDoc = {
  _id: string;
  userId: string;
  rollNo: string;
  studentName: string;
  sectionId?: string | null;
  sectionName?: string | null;
  semesterId?: string | null;
  semesterNo?: number | null;
  majorId?: string | null;
  majorCode?: string | null;
  termId?: string | null;
};

type PublishedGenDoc = {
  _id: string;
  termId: string;
  generationAttemptId?: string | null;
  republishPreviousAttemptId?: string | null;
  status?: string | null;
  publishedAt?: Date | string | null;
  createdAt?: Date | string | null;
};

type TermDoc = {
  _id: string;
  academicYear?: number | string | null;
  examTypeId?: string | null;
  status?: string | null;
};

function rowMatchesStudentSection(
  row: ClassScheduleRow,
  sectionId: string,
  sectionName: string,
): boolean {
  if (!sectionId && !sectionName) return false;
  if (sectionId && Array.isArray(row.sectionIds) && row.sectionIds.includes(sectionId)) {
    return true;
  }
  const normalizedTarget = sectionName.trim().toUpperCase();
  if (!normalizedTarget) return false;
  const rowSections = Array.isArray(row.sections) ? row.sections : [];
  if (rowSections.some((s) => s.trim().toUpperCase() === normalizedTarget)) return true;
  const rawName = (row.sectionName ?? '').trim();
  if (rawName) {
    const parts = rawName
      .split(/[+,/&]/)
      .map((p) => p.trim().toUpperCase())
      .filter(Boolean);
    if (parts.includes(normalizedTarget)) return true;
  }
  return false;
}

function rowMatchesStudentSemester(
  row: ClassScheduleRow,
  semesterId: string,
  semesterNo: number | null,
): boolean {
  if (semesterId && row.semesterId && row.semesterId === semesterId) return true;
  if (semesterNo != null && row.semesterNo != null && Number(row.semesterNo) === semesterNo) {
    return true;
  }
  return false;
}

function courseMatchesStudentMajor(
  courseMajorCode: string | null | undefined,
  courseCode: string | null | undefined,
  studentMajorCode: string,
): boolean {
  if (!studentMajorCode) return true;
  const normStudent = studentMajorCode.trim().toUpperCase();
  if (normStudent === 'CST') return true;
  const normCourse = (courseMajorCode ?? '').trim().toUpperCase();
  if (!normCourse || normCourse === 'CST') return true;
  if (normCourse === normStudent) return true;
  // General/common courses (e.g. M-, E-, P-, CST-) apply to all majors
  const prefix = (courseCode ?? '').trim().toUpperCase().split('-')[0] ?? '';
  if (prefix && prefix !== 'CS' && prefix !== 'CT') return true;
  return false;
}

/** ScheduleResponse[] — published schedules for one student, filtered by
 * semester, major, and section.
 *
 * `termId` is optional: when omitted (or when a base term with no published
 * timetable is passed), the route resolves the latest PUBLISHED generation
 * whose term matches the student's semester parity (odd → Midterm, even → Final).
 * Optional `meetingType=LAB` returns only LAB schedules.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { id } = await params;
  const searchParams = new URL(request.url).searchParams;
  const requestedTermId = searchParams.get('termId');
  const meetingTypeFilter = searchParams.get('meetingType')?.toUpperCase() ?? null;

  const users = collection<{ _id: string; email: string }>(COL.users);
  const students = collection<StudentDoc>(COL.students);

  const user = await users.findOne({ email: identity.email });
  if (!user) return notFound('No user profile for session');

  const student = await students.findOne({ _id: id });
  if (!student) return notFound('Student not found');

  // Students may only access their own schedules.
  if (!isStaffRole(identity.role) && student.userId !== user._id) {
    return forbidden('Students may only access their own schedules');
  }

  const sectionId = student.sectionId ?? '';
  const sectionName = student.sectionName ?? '';
  const semesterId = student.semesterId ?? '';
  const semesterNo =
    student.semesterNo != null
      ? Number(student.semesterNo)
      : semesterId.startsWith('semester-')
        ? Number(semesterId.replace('semester-', '')) || null
        : null;
  const majorCode = student.majorCode ?? '';

  const genCol = collection<PublishedGenDoc>(COL.generationSessions);
  const publishedFilter: Filter<PublishedGenDoc> = {
    $or: [
      { status: 'PUBLISHED' },
      { status: 'GENERATING', republishPreviousAttemptId: { $type: 'string' } },
    ],
  };

  let published: PublishedGenDoc | null = null;
  if (requestedTermId && requestedTermId !== 'auto') {
    published = await genCol.findOne(
      { termId: requestedTermId, ...publishedFilter },
      { sort: { publishedAt: -1, createdAt: -1 } },
    );
  }

  // If no termId was passed, or the requested term (e.g. base term-active) has
  // no published timetable, automatically pick the latest published generation
  // matching the student's semester parity (odd → Midterm, even → Final).
  if (!published) {
    const allPublished = await genCol
      .find(publishedFilter, { sort: { publishedAt: -1, createdAt: -1 } })
      .toArray();
    if (allPublished.length > 0) {
      if (semesterNo != null) {
        const wantMidterm = semesterNo % 2 === 1;
        const termIds = [...new Set(allPublished.map((g) => g.termId))];
        const termDocs = await collection<TermDoc>(COL.academicTerms)
          .find({ _id: { $in: termIds } })
          .toArray();
        const termById = new Map(termDocs.map((t) => [t._id, t]));
        published =
          allPublished.find((g) => {
            const t = termById.get(g.termId);
            const label = `${t?.examTypeId ?? ''} ${g.termId}`.toLowerCase();
            return wantMidterm ? label.includes('mid') : label.includes('final');
          }) ?? allPublished[0];
      } else {
        published = allPublished[0];
      }
    }
  }

  if (!published) return NextResponse.json([]);

  const rawSchedules = await collection<ClassScheduleRow>(COL.classSchedules)
    .find({
      ...scheduleFilterForGeneration(published),
      termId: published.termId,
      scheduleStatus: { $ne: 'CANCELLED' },
    })
    .toArray();

  // Filter strictly by student's semester and section first
  const cohortMatched = rawSchedules.filter(
    (row) =>
      rowMatchesStudentSemester(row, semesterId, semesterNo) &&
      rowMatchesStudentSection(row, sectionId, sectionName) &&
      (!meetingTypeFilter || (row.meetingType ?? 'LECTURE').toUpperCase() === meetingTypeFilter),
  );

  // Filter by student's major using the authoritative courses collection
  const courseCodes = [
    ...new Set(cohortMatched.map((r) => r.courseCode).filter((c): c is string => Boolean(c))),
  ];
  const courseDocs =
    courseCodes.length > 0
      ? await collection<{ _id: string; courseCode: string; majorCode?: string | null }>(
          COL.courses,
        )
          .find({ courseCode: { $in: courseCodes } })
          .toArray()
      : [];
  const majorByCourseCode = new Map(
    courseDocs.map((c) => [c.courseCode, c.majorCode ?? null]),
  );

  const filtered = cohortMatched.filter((row) =>
    courseMatchesStudentMajor(
      row.courseCode ? majorByCourseCode.get(row.courseCode) : null,
      row.courseCode,
      majorCode,
    ),
  );

  const slots = await loadSlotTimes();
  const out: ScheduleResponse[] = filtered
    .map((row) => scheduleToDto(row, slots))
    .sort((a, b) => a.dayOfWeek - b.dayOfWeek || a.startPeriodNo - b.startPeriodNo);
  return NextResponse.json(out);
}
