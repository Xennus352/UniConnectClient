import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, newId } from '@/lib/mongo';
import { unauth, badRequest } from '@/lib/route-helpers';
import {
  buildGroupName,
  groupMemberFromAssignment,
  loadJoinContext,
  requireHodOrAdmin,
  resolveBaseTermId,
  type CourseRow,
  type MeetingRequirementRow,
  type TeachingAssignmentRow,
  type TeachingGroupRow,
} from '@/lib/curriculum';
import type { MeetingType } from '@/components/shared/api';

export interface CurriculumExcelImportRow {
  rowNumber: number;
  department?: string;
  courseCode: string;
  semesterNo?: number | null;
  meetingType: string;
  sessionsPerWeek: number;
  periodsPerSession: number;
  combined?: boolean;
  sections?: string[];
  lecturer?: string;
}

interface OrgUnitDoc {
  _id: string;
  unitCode?: string;
  unitName?: string;
  unitType?: string;
}

interface StaffDoc {
  _id: string;
  staffNo?: string;
  staffName?: string;
  unitId?: string;
}

interface SectionDoc {
  _id: string;
  sectionName: string;
}

function normalizeMeetingType(raw: string): MeetingType | null {
  const v = raw.trim().toUpperCase();
  if (v === 'LECTURE' || v === 'LEC' || v === 'L' || v === 'စာသင်') return 'LECTURE';
  if (v === 'LAB' || v === 'LABORATORY' || v === 'လက်တွေ့') return 'LAB';
  if (v === 'PRACTICAL' || v === 'PRAC' || v === 'PRACTICAL_LAB' || v === 'PRACTICAL LAB') return 'PRACTICAL';
  if (v === 'LISTENING' || v === 'LISTEN' || v === 'LANGUAGE_LAB' || v === 'LANGUAGE LAB') return 'LISTENING';
  return null;
}

/**
 * Parse a lecturer cell which may be:
 *  - a single lecturer name/staffNo for all listed sections: "Daw Thiri Win"
 *  - per-section mappings: "A: Daw Thiri Win; B: U Kyaw Swar Lin"
 */
function resolveLecturerForSection(
  rawLecturer: string,
  sectionName: string,
): string {
  const trimmed = rawLecturer.trim();
  if (!trimmed) return '';
  if (trimmed.includes(':')) {
    const parts = trimmed.split(/[;\n]+/).map((p) => p.trim()).filter(Boolean);
    for (const part of parts) {
      const idx = part.indexOf(':');
      if (idx === -1) continue;
      const secKey = part.slice(0, idx).trim().toUpperCase();
      const val = part.slice(idx + 1).trim();
      if (secKey === sectionName.toUpperCase()) return val;
    }
    // Fallback to first mapped lecturer if section key wasn't listed
    const first = parts[0];
    if (first && first.includes(':')) return first.slice(first.indexOf(':') + 1).trim();
  }
  return trimmed;
}

/**
 * POST /api/curriculum/import-excel
 *
 * Bulk-imports Course Meeting Requirements (LECTURE / LAB, sessionsPerWeek,
 * periodsPerSession), Teaching Assignments (section + lecturer), and Combined
 * Classes (teachingAssignmentGroups) per department.
 *
 * Authorization:
 *   - Admin: may import for any ACADEMIC faculty/department.
 *   - HOD: may import ONLY for courses belonging to their own faculty/department.
 */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const guard = await requireHodOrAdmin(identity);
  if (!guard.ok) {
    return NextResponse.json({ message: guard.message }, { status: 403 });
  }
  const isAdmin = !guard.staff;
  const hodUnitId = guard.staff?.unitId ?? null;

  const body = (await request.json().catch(() => null)) as {
    termId?: string | null;
    rows?: CurriculumExcelImportRow[];
  } | null;

  const rows = Array.isArray(body?.rows) ? body!.rows : [];
  if (rows.length === 0) {
    return badRequest('No rows provided to import');
  }

  // Resolve target base term for teaching assignments & combined classes
  let baseTermId = 'term-active';
  if (body?.termId && typeof body.termId === 'string') {
    baseTermId = await resolveBaseTermId(body.termId);
  } else {
    const activeBase = await collection<{ _id: string; examTypeId?: string | null; status?: string }>(
      COL.academicTerms,
    ).findOne({ status: 'ACTIVE', $or: [{ examTypeId: null }, { examTypeId: { $exists: false } }] });
    if (activeBase?._id) baseTermId = activeBase._id;
  }

  const [orgUnits, allCourses, allSections, allStaff] = await Promise.all([
    collection<OrgUnitDoc>(COL.organizationalUnits).find({}).toArray(),
    collection<CourseRow>(COL.courses).find({}).toArray(),
    collection<SectionDoc>(COL.sections).find({}).toArray(),
    collection<StaffDoc>(COL.staff).find({}).toArray(),
  ]);

  const unitById = new Map(orgUnits.map((u) => [u._id, u]));
  const unitByKey = new Map<string, OrgUnitDoc>();
  for (const u of orgUnits) {
    if (u.unitCode) unitByKey.set(u.unitCode.trim().toUpperCase(), u);
    if (u.unitName) unitByKey.set(u.unitName.trim().toUpperCase(), u);
    unitByKey.set(u._id.trim().toUpperCase(), u);
  }

  const courseByCode = new Map<string, CourseRow>();
  for (const c of allCourses) {
    courseByCode.set(c.courseCode.trim().toUpperCase(), c);
  }

  const sectionByName = new Map<string, SectionDoc>();
  for (const s of allSections) {
    sectionByName.set(s.sectionName.trim().toUpperCase(), s);
  }

  const staffByKey = new Map<string, StaffDoc>();
  for (const st of allStaff) {
    if (st.staffName) staffByKey.set(st.staffName.trim().toLowerCase(), st);
    if (st.staffNo) staffByKey.set(st.staffNo.trim().toLowerCase(), st);
    staffByKey.set(st._id.trim().toLowerCase(), st);
  }

  const errors: Array<{ row: number; message: string }> = [];

  // Group validated CMRs, assignments, and combined intentions by courseId
  const cmrByCourse = new Map<
    string,
    Map<string, { meetingType: MeetingType; sessionsPerWeek: number; periodsPerSession: number }>
  >();
  const assignmentsToUpsert = new Map<
    string,
    { course: CourseRow; section: SectionDoc; staff: StaffDoc }
  >();
  const combinedSectionsByCourse = new Map<string, { course: CourseRow; sectionIds: Set<string> }>();

  let processedRows = 0;

  for (const r of rows) {
    const rowNo = Number(r.rowNumber) || 0;
    const codeKey = (r.courseCode ?? '').trim().toUpperCase();
    if (!codeKey) {
      errors.push({ row: rowNo, message: 'Missing course code' });
      continue;
    }

    const course = courseByCode.get(codeKey);
    if (!course) {
      errors.push({ row: rowNo, message: `Course not found: ${r.courseCode}` });
      continue;
    }

    // Check department / faculty authorization
    const courseUnit = unitById.get(course.unitId);
    if (courseUnit && (courseUnit.unitType ?? '').toUpperCase() !== 'ACADEMIC') {
      errors.push({
        row: rowNo,
        message: `${course.courseCode} belongs to a non-academic unit (${courseUnit.unitName ?? course.unitId})`,
      });
      continue;
    }
    if (!isAdmin && hodUnitId && course.unitId !== hodUnitId) {
      errors.push({
        row: rowNo,
        message: `Access denied: ${course.courseCode} does not belong to your faculty/department`,
      });
      continue;
    }
    if (r.department && r.department.trim()) {
      const matchedUnit = unitByKey.get(r.department.trim().toUpperCase());
      if (matchedUnit && matchedUnit._id !== course.unitId) {
        errors.push({
          row: rowNo,
          message: `Department mismatch: ${course.courseCode} belongs to ${courseUnit?.unitName ?? course.unitId}, not ${r.department}`,
        });
        continue;
      }
    }

    // Optional semester sanity check
    if (r.semesterNo != null && Number.isFinite(Number(r.semesterNo))) {
      const sem = Number(r.semesterNo);
      if (course.semesterNo && sem !== course.semesterNo) {
        errors.push({
          row: rowNo,
          message: `Semester mismatch: ${course.courseCode} is Semester ${course.semesterNo}, not Semester ${sem}`,
        });
        continue;
      }
    }

    // Validate meeting requirement
    const meetingType = normalizeMeetingType(r.meetingType ?? '');
    const spw = Math.floor(Number(r.sessionsPerWeek));
    const pps = Math.floor(Number(r.periodsPerSession));
    if (!meetingType) {
      errors.push({ row: rowNo, message: `Invalid meeting type: "${r.meetingType}" (use LECTURE or LAB)` });
      continue;
    }
    if (!Number.isFinite(spw) || spw < 1 || spw > 6) {
      errors.push({ row: rowNo, message: `Invalid sessions per week: ${r.sessionsPerWeek} (must be 1–6)` });
      continue;
    }
    if (!Number.isFinite(pps) || pps < 1 || pps > 4) {
      errors.push({ row: rowNo, message: `Invalid periods per session: ${r.periodsPerSession} (must be 1–4)` });
      continue;
    }

    let courseCmrs = cmrByCourse.get(course._id);
    if (!courseCmrs) {
      courseCmrs = new Map();
      cmrByCourse.set(course._id, courseCmrs);
    }
    const cmrKey = `${meetingType}|${spw}|${pps}`;
    courseCmrs.set(cmrKey, { meetingType, sessionsPerWeek: spw, periodsPerSession: pps });

    // Optional sections & lecturer assignment
    const secNames = (r.sections ?? [])
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);

    const resolvedSections: SectionDoc[] = [];
    let secError = false;
    for (const secName of secNames) {
      const secDoc = sectionByName.get(secName);
      if (!secDoc) {
        errors.push({ row: rowNo, message: `Unknown section "${secName}" for ${course.courseCode}` });
        secError = true;
        break;
      }
      resolvedSections.push(secDoc);
    }
    if (secError) continue;

    if (r.lecturer && r.lecturer.trim() && resolvedSections.length > 0) {
      let staffError = false;
      for (const secDoc of resolvedSections) {
        const lecLookup = resolveLecturerForSection(r.lecturer, secDoc.sectionName);
        if (!lecLookup) continue;
        const staffDoc = staffByKey.get(lecLookup.toLowerCase());
        if (!staffDoc) {
          errors.push({
            row: rowNo,
            message: `Lecturer not found: "${lecLookup}" (for ${course.courseCode} Section ${secDoc.sectionName})`,
          });
          staffError = true;
          break;
        }
        assignmentsToUpsert.set(`${course._id}|${secDoc._id}`, {
          course,
          section: secDoc,
          staff: staffDoc,
        });
      }
      if (staffError) continue;
    }

    if (r.combined && resolvedSections.length >= 2) {
      let entry = combinedSectionsByCourse.get(course._id);
      if (!entry) {
        entry = { course, sectionIds: new Set<string>() };
        combinedSectionsByCourse.set(course._id, entry);
      }
      for (const secDoc of resolvedSections) entry.sectionIds.add(secDoc._id);
    }

    processedRows++;
  }

  // 1) Upsert Course Meeting Requirements per course
  const cmrCol = collection<MeetingRequirementRow>(COL.courseMeetingRequirements);
  let requirementsUpdated = 0;

  for (const [courseId, reqMap] of cmrByCourse.entries()) {
    const reqList = [...reqMap.values()];
    const totalPeriods = reqList.reduce((s, x) => s + x.sessionsPerWeek * x.periodsPerSession, 0);
    if (totalPeriods > 6) {
      const c = allCourses.find((x) => x._id === courseId);
      errors.push({
        row: 0,
        message: `${c?.courseCode ?? courseId}: total weekly periods (${totalPeriods}) exceeds limit (6); skipped CMR update`,
      });
      continue;
    }
    await cmrCol.deleteMany({ courseId });
    const now = new Date();
    const docs: MeetingRequirementRow[] = reqList.map((item) => ({
      _id: newId(),
      courseId,
      meetingType: item.meetingType,
      sessionsPerWeek: item.sessionsPerWeek,
      periodsPerSession: item.periodsPerSession,
      createdAt: now,
    }));
    if (docs.length > 0) {
      await cmrCol.insertMany(docs);
      requirementsUpdated += docs.length;
    }
  }

  // 2) Upsert Teaching Assignments
  const taCol = collection<TeachingAssignmentRow>(COL.teachingAssignments);
  let assignmentsUpserted = 0;

  for (const { course, section, staff } of assignmentsToUpsert.values()) {
    const existing = await taCol.findOne({
      termId: baseTermId,
      courseId: course._id,
      sectionId: section._id,
      assignmentStatus: { $ne: 'CANCELLED' },
    });
    if (existing) {
      await taCol.updateOne(
        { _id: existing._id },
        {
          $set: {
            staffId: staff._id,
          },
        },
      );
    } else {
      await taCol.insertOne({
        _id: newId(),
        termId: baseTermId,
        courseId: course._id,
        sectionId: section._id,
        sectionName: section.sectionName,
        staffId: staff._id,
        assignmentStatus: 'ACTIVE',
      });
    }
    assignmentsUpserted++;
  }

  // 3) Upsert Combined Classes
  const groupCol = collection<TeachingGroupRow>(COL.teachingAssignmentGroups);
  let combinedGroupsUpserted = 0;

  for (const { course, sectionIds } of combinedSectionsByCourse.values()) {
    const secIdList = [...sectionIds];
    if (secIdList.length < 2) continue;
    const courseTAs = await taCol
      .find({
        termId: baseTermId,
        courseId: course._id,
        sectionId: { $in: secIdList },
        assignmentStatus: { $ne: 'CANCELLED' },
      })
      .toArray();
    if (courseTAs.length < 2) {
      errors.push({
        row: 0,
        message: `${course.courseCode}: needs at least 2 active section teaching assignments to create a combined class`,
      });
      continue;
    }
    const ctx = await loadJoinContext({
      courseIds: [course._id],
      staffIds: courseTAs.map((a) => a.staffId),
      sectionIds: courseTAs.map((a) => a.sectionId),
      termIds: [baseTermId],
    });
    const sectionNames = courseTAs.map(
      (a) => ctx.sections.get(a.sectionId)?.sectionName ?? a.sectionName ?? '',
    );
    const members = courseTAs
      .map((a) => groupMemberFromAssignment(a, ctx))
      .sort((a, b) => a.sectionName.localeCompare(b.sectionName));
    const groupName = buildGroupName(course.courseCode, sectionNames);

    const existingGroup = await groupCol.findOne({ termId: baseTermId, courseId: course._id });
    if (existingGroup) {
      await groupCol.updateOne(
        { _id: existingGroup._id },
        { $set: { members, groupName } },
      );
    } else {
      await groupCol.insertOne({
        _id: newId(),
        termId: baseTermId,
        courseId: course._id,
        courseCode: course.courseCode,
        courseName: course.courseName,
        semesterNo: course.semesterNo ?? 0,
        groupName,
        createdAt: new Date(),
        members,
      });
    }
    combinedGroupsUpserted++;
  }

  return NextResponse.json({
    ok: true,
    summary: {
      totalRows: rows.length,
      processedRows,
      requirementsUpdated,
      assignmentsUpserted,
      combinedGroupsUpserted,
      errorCount: errors.length,
    },
    errors,
  });
}
