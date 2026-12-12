// ============================================================================
// lib/generation/input-loader.ts
//
// Loads the frozen solver's input from MongoDB.
//
// This module deliberately depends on a injected `Db` rather than on
// `lib/mongo` so it can also run inside the opt-in dispatcher process and in
// isolated-database tests. It performs reads only.
//
// Raw assignment documents are flat (`courseId`, `staffId`, `sectionId`); the
// solver's `TeachingAssignmentRef` requires resolved nested references. Missing
// references are represented with placeholders (null unitId) so the pre-solver
// ownership validator can reject the generation with a precise reason instead
// of silently dropping rows.
// ============================================================================

import type { Db } from 'mongodb';
import type {
  CombinedGroupProjectionDiagnostic,
  CombinedGroupProjectionStatus,
  CourseMeetingRequirementRef,
  CourseRef,
  SectionRef,
  SemesterRef,
  SolverInput,
  StaffRef,
  TeachingAssignmentGroupMemberRef,
  TeachingAssignmentRef,
  TimeSlotRef,
} from '../timetable/solver.ts';
import { resolveStaffActivityMap, type TermWindow } from './staff-activity.ts';

export const INPUT_COLLECTIONS = {
  teachingAssignments: 'teachingAssignments',
  teachingAssignmentGroups: 'teachingAssignmentGroups',
  courseMeetingRequirements: 'courseMeetingRequirements',
  timeSlots: 'timeSlots',
  semesters: 'semesters',
  sections: 'sections',
  courses: 'courses',
  staff: 'staff',
  users: 'users',
  academicTerms: 'academicTerms',
} as const;

interface RawAssignment {
  _id: string;
  termId: string;
  courseId: string;
  staffId: string;
  sectionId: string;
  courseCode?: string;
  courseName?: string;
  sectionName?: string;
  staffNo?: string;
  assignmentStatus?: string | null;
}

interface RawGroup {
  _id: string;
  termId: string;
  courseId: string;
  groupName?: string | null;
  members?: (string | { assignmentId?: string; _id?: string })[] | null;
}

interface CourseDoc extends CourseRef {
  _id: string;
}

interface StaffDoc extends StaffRef {
  _id: string;
  joinedAt?: string | Date | null;
  leftDate?: string | Date | null;
  userId?: string | null;
}

interface UserDoc {
  _id: string;
  isActive?: boolean | null;
}

export interface TermDoc extends TermWindow {
  _id: string;
  examTypeId?: string | null;
}

interface SectionDoc extends SectionRef {
  _id: string;
}

interface SemesterDoc extends SemesterRef {
  _id: string;
}

interface RequirementDoc extends CourseMeetingRequirementRef {
  _id: string;
}

interface TimeSlotDoc extends TimeSlotRef {
  _id: string;
}

function isInScope(
  assignment: RawAssignment,
  scope: Map<string, Set<string>> | null | undefined,
  courseSemester: (courseId: string) => string | null,
): boolean {
  if (!scope || scope.size === 0) return true;
  const semesterId = courseSemester(assignment.courseId);
  if (!semesterId || !scope.has(semesterId)) return false;
  const sections = scope.get(semesterId);
  return !sections || sections.size === 0 || sections.has(assignment.sectionId);
}

function memberId(member: string | { assignmentId?: string; _id?: string }): string | null {
  if (typeof member === 'string') return member;
  return member.assignmentId ?? member._id ?? null;
}

/**
 * Resolve the assignment base term for a requested term.
 *
 * Exam terms (midterm/final) are scheduling windows inside an academic year;
 * teaching assignments are created once on that year's base term (in this
 * clone: `term-active`). When the requested term has no assignments of its
 * own, resolve the base term with the same `academicYear` that does.
 *
 * Read-only: never writes or copies assignment rows.
 */
export async function resolveAssignmentTermId(
  db: Db,
  requestedTerm: TermDoc | null,
): Promise<string | null> {
  if (!requestedTerm) return null;

  const termIds = (await db
    .collection<RawAssignment>(INPUT_COLLECTIONS.teachingAssignments)
    .distinct('termId', { assignmentStatus: { $ne: 'CANCELLED' } })) as string[];
  if (termIds.length === 0) return null;

  const candidates = await db
    .collection<TermDoc>(INPUT_COLLECTIONS.academicTerms)
    .find({ _id: { $in: termIds } })
    .toArray();

  const sameYear = candidates.filter(
    (term) => Number(term.academicYear) === Number(requestedTerm.academicYear),
  );
  if (sameYear.length === 0) return null;

  // Prefer the base (non-exam) term, then the most recent start date.
  sameYear.sort((a, b) => {
    const aExam = a.examTypeId ? 1 : 0;
    const bExam = b.examTypeId ? 1 : 0;
    if (aExam !== bExam) return aExam - bExam;
    return String(b.startDate ?? '').localeCompare(String(a.startDate ?? ''));
  });

  return sameYear[0]._id;
}

/**
 * Load everything the solver needs for one generation.
 *
 * Read-only. The returned maps are complete for all referenced rows; unresolved
 * references are replaced with null-unit placeholders so validation blocks the
 * run before the solver sees inconsistent data.
 */
export async function loadSolverInput(
  db: Db,
  params: {
    generationId: string;
    termId: string;
    scope: Map<string, Set<string>> | null;
  },
): Promise<SolverInput> {
  const { generationId, termId, scope } = params;

  const requestedTerm = await db
    .collection<TermDoc>(INPUT_COLLECTIONS.academicTerms)
    .findOne({ _id: termId });

  let dataTermId = termId;
  let rawAssignments = await db
    .collection<RawAssignment>(INPUT_COLLECTIONS.teachingAssignments)
    .find({ termId, assignmentStatus: { $ne: 'CANCELLED' } })
    .toArray();

  if (rawAssignments.length === 0) {
    const fallbackTermId = await resolveAssignmentTermId(db, requestedTerm);
    if (fallbackTermId && fallbackTermId !== termId) {
      dataTermId = fallbackTermId;
      rawAssignments = await db
        .collection<RawAssignment>(INPUT_COLLECTIONS.teachingAssignments)
        .find({ termId: dataTermId, assignmentStatus: { $ne: 'CANCELLED' } })
        .toArray();
      console.warn(
        `[generation] term '${termId}' has no teaching assignments; using '${dataTermId}' ` +
          `(academicYear ${requestedTerm?.academicYear ?? '?'})`,
      );
    }
  }

  const courseIds = [...new Set(rawAssignments.map((a) => a.courseId))];
  const staffIds = [...new Set(rawAssignments.map((a) => a.staffId))];
  const sectionIds = [...new Set(rawAssignments.map((a) => a.sectionId))];

  const [courseDocs, staffDocs, sectionDocs, semesterDocs, slotDocs, requirementDocs, groupDocs, termDoc] =
    await Promise.all([
      courseIds.length
        ? db.collection<CourseDoc>(INPUT_COLLECTIONS.courses).find({ _id: { $in: courseIds } }).toArray()
        : Promise.resolve([] as CourseDoc[]),
      staffIds.length
        ? db.collection<StaffDoc>(INPUT_COLLECTIONS.staff).find({ _id: { $in: staffIds } }).toArray()
        : Promise.resolve([] as StaffDoc[]),
      sectionIds.length
        ? db
            .collection<SectionDoc>(INPUT_COLLECTIONS.sections)
            .find({ _id: { $in: sectionIds } })
            .toArray()
        : Promise.resolve([] as SectionDoc[]),
      db.collection<SemesterDoc>(INPUT_COLLECTIONS.semesters).find({}).toArray(),
      db
        .collection<TimeSlotDoc>(INPUT_COLLECTIONS.timeSlots)
        .find({})
        .sort({ displayOrder: 1 })
        .toArray(),
      courseIds.length
        ? db
            .collection<RequirementDoc>(INPUT_COLLECTIONS.courseMeetingRequirements)
            .find({ courseId: { $in: courseIds } })
            .toArray()
        : Promise.resolve([] as RequirementDoc[]),
      db.collection<RawGroup>(INPUT_COLLECTIONS.teachingAssignmentGroups).find({ termId: dataTermId }).toArray(),
      Promise.resolve(requestedTerm),
    ]);

  // Lecturer activity for this exact term (see generation/staff-activity.ts).
  const staffUserIds = [...new Set(staffDocs.map((s) => s.userId).filter((id): id is string => !!id))];
  const userDocs = staffUserIds.length
    ? await db
        .collection<UserDoc>(INPUT_COLLECTIONS.users)
        .find({ _id: { $in: staffUserIds } })
        .toArray()
    : [];
  const userById = new Map(userDocs.map((u) => [u._id, u]));
  const termWindow: TermWindow = {
    startDate: termDoc?.startDate ?? null,
    endDate: termDoc?.endDate ?? null,
    academicYear: termDoc?.academicYear ?? null,
  };
  const staffActivity = resolveStaffActivityMap(
    staffDocs.map((s) => ({
      staffId: s._id,
      staffName: s.staffName,
      joinedAt: s.joinedAt ?? null,
      leftDate: s.leftDate ?? null,
      userId: s.userId ?? null,
      userIsActive: s.userId ? userById.get(s.userId)?.isActive ?? null : null,
    })),
    termWindow,
  );

  const courseMap = new Map(courseDocs.map((c) => [c._id, c]));
  const staffMap = new Map(staffDocs.map((s) => [s._id, s]));
  const sectionMap = new Map(sectionDocs.map((s) => [s._id, s]));

  const courseSemester = (courseId: string): string | null =>
    courseMap.get(courseId)?.semesterId ?? null;

  const assignments: TeachingAssignmentRef[] = [];
  const assignmentById = new Map<string, TeachingAssignmentRef>();

  for (const raw of rawAssignments) {
    if (!isInScope(raw, scope, courseSemester)) continue;

    const course = courseMap.get(raw.courseId) ?? {
      _id: raw.courseId,
      courseCode: raw.courseCode ?? raw.courseId,
      courseName: raw.courseName ?? raw.courseId,
      semesterId: null,
      semesterNo: null,
      unitId: null,
      unitName: null,
      isRequired: true,
    };
    const staff = staffMap.get(raw.staffId) ?? {
      _id: raw.staffId,
      staffName: raw.staffId,
      unitId: null,
      unitName: null,
    };
    const section = sectionMap.get(raw.sectionId) ?? {
      _id: raw.sectionId,
      sectionName: raw.sectionName ?? raw.sectionId,
    };

    const enriched: TeachingAssignmentRef = {
      _id: raw._id,
      courseId: raw.courseId,
      course,
      staffId: raw.staffId,
      staff,
      sectionId: raw.sectionId,
      section,
      assignmentStatus: raw.assignmentStatus ?? null,
    };
    assignments.push(enriched);
    assignmentById.set(enriched._id, enriched);
  }

  // ---------------------------------------------------------------------------
  // Combined-group projection (the ONLY authorized membership rule change)
  //
  // A combined group is a shared delivery relationship: effective members for
  // the current scope are `group.members ∩ scope`. If at least two valid
  // members survive, ONE combined delivery unit covers them. If exactly one
  // survives, the group is projected to its singleton assignment rows (the
  // member still gets a timetable). If none survive, nothing is emitted and a
  // diagnostic explains why. NOTHING is written back to teachingAssignmentGroups.
  // ---------------------------------------------------------------------------
  const allGroupMemberIds = [
    ...new Set(
      groupDocs.flatMap((g) =>
        (g.members ?? []).map(memberId).filter((id): id is string => !!id),
      ),
    ),
  ];
  const memberDocs = allGroupMemberIds.length
    ? await db
        .collection<RawAssignment>(INPUT_COLLECTIONS.teachingAssignments)
        .find({ _id: { $in: allGroupMemberIds } })
        .toArray()
    : [];
  const memberDocById = new Map(memberDocs.map((d) => [d._id, d]));

  const groupMembersByGroup = new Map<string, TeachingAssignmentGroupMemberRef[]>();
  const projectionDiagnostics: CombinedGroupProjectionDiagnostic[] = [];
  for (const group of groupDocs) {
    const course = courseMap.get(group.courseId);
    const courseCode = course?.courseCode;
    const semesterId = course?.semesterId ?? null;
    const groupName = (group as unknown as { groupName?: string | null }).groupName ?? null;
    const originalMemberIds = (group.members ?? [])
      .map(memberId)
      .filter((id): id is string => !!id);
    const originalMemberSections = originalMemberIds.map(
      (id) => memberDocById.get(id)?.sectionId ?? 'UNKNOWN',
    );

    const resolved: TeachingAssignmentGroupMemberRef[] = [];
    const excludedMemberIds: string[] = [];
    const issues: string[] = [];
    for (const id of originalMemberIds) {
      const memberDoc = memberDocById.get(id);
      if (!memberDoc) {
        excludedMemberIds.push(id);
        issues.push(`MEMBER_NOT_FOUND: ${id}`);
        continue;
      }
      if (memberDoc.assignmentStatus === 'CANCELLED') {
        excludedMemberIds.push(id);
        issues.push(`MEMBER_CANCELLED: ${id}`);
        continue;
      }
      if (memberDoc.courseId !== group.courseId) {
        excludedMemberIds.push(id);
        issues.push(`MEMBER_COURSE_MISMATCH: ${id} course ${memberDoc.courseId} != ${group.courseId}`);
        continue;
      }
      const assignment = assignmentById.get(id);
      if (!assignment) {
        // Out-of-scope member — the expected exclusion, not an error.
        excludedMemberIds.push(id);
        continue;
      }
      resolved.push({
        assignment,
        group: { _id: group._id, course: courseMap.get(group.courseId) ?? assignment.course },
      });
    }

    const effectiveSections = resolved.map((r) => r.assignment.sectionId);
    const excludedSections = excludedMemberIds.map(
      (id) => memberDocById.get(id)?.sectionId ?? 'UNKNOWN',
    );
    const staffIds = [...new Set(resolved.map((r) => r.assignment.staffId))];
    const effectiveMemberIds = resolved.map((r) => r.assignment._id);

    const hasInvalidMember = issues.some(
      (i) =>
        i.startsWith('MEMBER_NOT_FOUND') ||
        i.startsWith('MEMBER_COURSE_MISMATCH') ||
        i.startsWith('MEMBER_CANCELLED'),
    );
    let status: CombinedGroupProjectionStatus;
    let action: string;
    if (hasInvalidMember) {
      status = 'INVALID_MEMBERS';
      action =
        'rejected — invalid group metadata (missing/cancelled/wrong-course member). No combined delivery or singleton fallback built from this group for this generation.';
      issues.push('GROUP_METADATA_INVALID');
      // Do not register the group; CMR validation rejects the generation with DEFINITE_INVALID.
    } else if (resolved.length >= 2) {
      status = resolved.length === originalMemberIds.length ? 'FULL' : 'PROJECTED';
      action =
        status === 'FULL'
          ? 'full combined delivery for the selected scope (all original members in scope)'
          : `combined delivery projected to the selected subset (${effectiveMemberIds.length} of ${originalMemberIds.length} members in scope)`;
      groupMembersByGroup.set(group._id, resolved);
    } else if (resolved.length === 1) {
      status = 'SINGLE_MEMBER_FALLBACK';
      action =
        'exactly one selected member — combined delivery suppressed; that member is scheduled through its singleton assignment rows (same CMR requirements)';
      issues.push('SINGLE_MEMBER_OUT_OF_SCOPE');
    } else {
      status = 'OUT_OF_SCOPE_NO_MEMBER';
      action =
        'no member of this group is in scope — no combined delivery emitted; the group is omitted entirely from the solver input for this generation';
      issues.push('COMBINED_GROUP_NO_MEMBER_IN_SCOPE');
    }
    if (issues.some((i) => i.startsWith('MEMBER_NOT_FOUND') || i.startsWith('MEMBER_COURSE_MISMATCH') || i.startsWith('MEMBER_CANCELLED')) && status !== 'INVALID_MEMBERS') {
      issues.push('GROUP_METADATA_INVALID');
    }

    projectionDiagnostics.push({
      groupId: group._id,
      groupName,
      courseId: group.courseId,
      courseCode,
      semesterId,
      originalMemberIds,
      originalMemberSections,
      effectiveMemberIds,
      effectiveMemberSections: effectiveSections,
      excludedMemberIds,
      excludedMemberSections: excludedSections,
      staffIds,
      status,
      action,
      issues,
    });
  }

  for (const diag of projectionDiagnostics) {
    if (diag.status !== 'FULL' || diag.issues.length) {
      console.warn(
        `[generation] combined-group projection ${diag.groupId} (${diag.courseCode ?? '?'}): status=${diag.status} ` +
          `effective=${diag.effectiveMemberSections.join('+') || 'none'} excluded=${diag.excludedMemberSections.length ? diag.excludedMemberSections.join('+') : diag.excludedMemberIds.join(',') || 'none'} ` +
          `issues=[${diag.issues.join(',')}] action="${diag.action}"`,
      );
    }
  }

  const requirementsByCourse = new Map<string, CourseMeetingRequirementRef[]>();
  for (const requirement of requirementDocs) {
    const list = requirementsByCourse.get(requirement.courseId) ?? [];
    list.push(requirement);
    requirementsByCourse.set(requirement.courseId, list);
  }
  for (const list of requirementsByCourse.values()) {
    list.sort((a, b) => a.meetingType.localeCompare(b.meetingType));
  }

  return {
    generationId,
    scope,
    assignments,
    groupMembersByGroup,
    requirementsByCourse,
    timeSlots: slotDocs,
    semesters: new Map(semesterDocs.map((s) => [s._id, s])),
    sections: new Map(sectionDocs.map((s) => [s._id, s])),
    staffActivity,
    projectionDiagnostics,
  };
}

/** Parse a persisted scope (new object or legacy `scopeJson` string). */
export function parseGenerationScope(
  value: unknown,
): Map<string, Set<string>> | null {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;

  // New shape: { [semesterId]: sectionId[] }
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.semesters)) {
    const out = new Map<string, Set<string>>();
    for (const [semesterId, sections] of Object.entries(record)) {
      if (!Array.isArray(sections)) continue;
      out.set(
        semesterId,
        new Set(sections.filter((s): s is string => typeof s === 'string')),
      );
    }
    return out.size > 0 ? out : null;
  }

  // Legacy Java shape: { examTypeId, semesters: [{ semesterId, sectionIds }] }
  const out = new Map<string, Set<string>>();
  for (const entry of record.semesters as unknown[]) {
    if (!entry || typeof entry !== 'object') continue;
    const sem = entry as { semesterId?: unknown; sectionIds?: unknown };
    if (typeof sem.semesterId !== 'string') continue;
    const sections = Array.isArray(sem.sectionIds)
      ? sem.sectionIds.filter((s): s is string => typeof s === 'string')
      : [];
    out.set(sem.semesterId, new Set(sections));
  }
  return out.size > 0 ? out : null;
}
