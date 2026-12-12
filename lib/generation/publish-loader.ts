// ============================================================================
// lib/generation/publish-loader.ts
//
// MongoDB loader for everything publish validation needs.
//
// Read-only. The loader is dependency-injected with a `Db` so it can run inside
// the opt-in dispatcher/tests without importing `server-only`. Publish
// validation itself is pure; this module only assembles the `PublishContext`.
// ============================================================================

import type { Db } from 'mongodb';
import type {
  CourseMeetingRequirementRef,
  SectionRef,
  StaffRef,
  TeachingAssignmentRef,
  TimeSlotRef,
} from '../timetable/solver.ts';
import type { AttemptScopedScheduleRow, GenerationDoc } from './worker.ts';
import type { PublishContext, PublishCourseRef, PublishGroup } from './publish-validation.ts';
import { parseGenerationScope, resolveAssignmentTermId, type TermDoc } from './input-loader.ts';

export const PUBLISH_COLLECTIONS = {
  generationSessions: 'generationSessions',
  classSchedules: 'classSchedules',
  teachingAssignments: 'teachingAssignments',
  teachingAssignmentGroups: 'teachingAssignmentGroups',
  courses: 'courses',
  staff: 'staff',
  courseMeetingRequirements: 'courseMeetingRequirements',
  timeSlots: 'timeSlots',
  sections: 'sections',
  students: 'students',
  majors: 'majors',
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
  assignmentStatus?: string | null;
}

interface RawGroup {
  _id: string;
  termId: string;
  courseId: string;
  members?: (string | { assignmentId?: string; _id?: string })[] | null;
}

interface CourseDoc extends PublishCourseRef {
  _id: string;
  majorCode?: string | null;
}

interface StaffDoc extends StaffRef {
  _id: string;
}

interface SectionDoc extends SectionRef {
  _id: string;
}

interface RequirementDoc extends CourseMeetingRequirementRef {
  _id: string;
}

interface TimeSlotDoc extends TimeSlotRef {
  _id: string;
}

interface StudentDoc {
  _id: string;
  termId?: string | null;
  sectionId?: string | null;
  sectionName?: string | null;
  majorCode?: string | null;
  majorId?: string | null;
}

interface MajorDoc {
  _id: string;
  majorCode?: string | null;
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function memberId(member: string | { assignmentId?: string; _id?: string }): string | null {
  if (typeof member === 'string') return member;
  return member.assignmentId ?? member._id ?? null;
}

function placeholderCourse(id: string): PublishCourseRef {
  return {
    _id: id,
    courseCode: id,
    courseName: id,
    semesterId: null,
    semesterNo: null,
    unitId: null,
    unitName: null,
    isRequired: true,
    majorCode: null,
  };
}

function scheduleFilterFor(generation: GenerationDoc): Record<string, unknown> {
  if (generation.generationAttemptId) {
    return {
      generationId: generation._id,
      generationAttemptId: generation.generationAttemptId,
    };
  }
  // Legacy drafts have no attempt id. This is only used so validation can
  // produce a precise NO_ATTEMPT_ID error; publish still refuses them.
  return {
    generationId: generation._id,
    $or: [{ generationAttemptId: null }, { generationAttemptId: { $exists: false } }],
  };
}

/**
 * Load the complete publish context for one generation.
 *
 * The generation document is passed in (not re-read) so the caller controls the
 * snapshot it is about to validate and promote.
 */
export async function loadPublishContext(
  db: Db,
  generation: GenerationDoc,
): Promise<PublishContext> {
  const termId = generation.termId;

  // Mirror loadSolverInput (input-loader.ts): exam terms (midterm/final) are
  // scheduling windows inside an academic year; teaching assignments are
  // created once on that year's base term. When the requested term has no
  // applicable (non-cancelled) assignments, resolve the base term using the
  // SAME academicYear — never a random one. The generation's termId itself is
  // unchanged: scope, row and term-matching checks below still compare
  // against it.
  const requestedTerm = await db
    .collection<TermDoc>(PUBLISH_COLLECTIONS.academicTerms)
    .findOne({ _id: termId });
  const ownApplicableAssignments = await db
    .collection<RawAssignment>(PUBLISH_COLLECTIONS.teachingAssignments)
    .countDocuments({ termId, assignmentStatus: { $ne: 'CANCELLED' } });
  let dataTermId = termId;
  if (ownApplicableAssignments === 0 && requestedTerm) {
    const fallbackTermId = await resolveAssignmentTermId(db, requestedTerm);
    if (fallbackTermId && fallbackTermId !== termId) dataTermId = fallbackTermId;
  }

  const [rawAssignments, rawGroups, slotDocs, sectionDocs, studentDocs, majorDocs] =
    await Promise.all([
      db
        .collection<RawAssignment>(PUBLISH_COLLECTIONS.teachingAssignments)
        .find({ termId: dataTermId, assignmentStatus: { $ne: 'CANCELLED' } })
        .toArray(),
      db
        .collection<RawGroup>(PUBLISH_COLLECTIONS.teachingAssignmentGroups)
        .find({ termId: dataTermId })
        .toArray(),
      db
        .collection<TimeSlotDoc>(PUBLISH_COLLECTIONS.timeSlots)
        .find({})
        .sort({ displayOrder: 1 })
        .toArray(),
      db.collection<SectionDoc>(PUBLISH_COLLECTIONS.sections).find({}).toArray(),
      db
        .collection<StudentDoc>(PUBLISH_COLLECTIONS.students)
        .find({ termId }, { projection: { sectionId: 1, sectionName: 1, majorCode: 1, majorId: 1 } })
        .toArray(),
      db.collection<MajorDoc>(PUBLISH_COLLECTIONS.majors).find({}).toArray(),
    ]);

  const courseIds = unique([
    ...rawAssignments.map((a) => a.courseId),
    ...rawGroups.map((g) => g.courseId),
  ]);
  const staffIds = unique(rawAssignments.map((a) => a.staffId));

  const [courseDocs, staffDocs, requirementDocs, schedules] = await Promise.all([
    courseIds.length
      ? db
          .collection<CourseDoc>(PUBLISH_COLLECTIONS.courses)
          .find({ _id: { $in: courseIds } })
          .toArray()
      : Promise.resolve([] as CourseDoc[]),
    staffIds.length
      ? db
          .collection<StaffDoc>(PUBLISH_COLLECTIONS.staff)
          .find({ _id: { $in: staffIds } })
          .toArray()
      : Promise.resolve([] as StaffDoc[]),
    courseIds.length
      ? db
          .collection<RequirementDoc>(PUBLISH_COLLECTIONS.courseMeetingRequirements)
          .find({ courseId: { $in: courseIds } })
          .toArray()
      : Promise.resolve([] as RequirementDoc[]),
    db
      .collection<AttemptScopedScheduleRow>(PUBLISH_COLLECTIONS.classSchedules)
      .find(scheduleFilterFor(generation))
      .toArray(),
  ]);

  const courseMap = new Map<string, PublishCourseRef>();
  for (const doc of courseDocs) {
    courseMap.set(doc._id, {
      _id: doc._id,
      courseCode: doc.courseCode ?? doc._id,
      courseName: doc.courseName ?? doc._id,
      semesterId: doc.semesterId ?? null,
      semesterNo: doc.semesterNo ?? null,
      unitId: doc.unitId ?? null,
      unitName: doc.unitName ?? null,
      isRequired: doc.isRequired ?? true,
      majorCode: doc.majorCode ?? null,
    });
  }
  const staffMap = new Map(staffDocs.map((s) => [s._id, s]));
  const sectionMap = new Map<string, SectionRef>(
    sectionDocs.map((s) => [s._id, { _id: s._id, sectionName: s.sectionName }]),
  );

  const assignments: TeachingAssignmentRef[] = rawAssignments.map((raw) => {
    const course = courseMap.get(raw.courseId) ?? placeholderCourse(raw.courseId);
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
    return {
      _id: raw._id,
      courseId: raw.courseId,
      course,
      staffId: raw.staffId,
      staff,
      sectionId: raw.sectionId,
      section,
      assignmentStatus: raw.assignmentStatus ?? null,
    };
  });
  const assignmentById = new Map(assignments.map((a) => [a._id, a]));

  const groups = new Map<string, PublishGroup>();
  for (const raw of rawGroups) {
    const members: TeachingAssignmentRef[] = [];
    for (const rawMember of raw.members ?? []) {
      const id = memberId(rawMember);
      if (!id) continue;
      const member = assignmentById.get(id);
      if (member) members.push(member);
    }
    groups.set(raw._id, {
      _id: raw._id,
      course: courseMap.get(raw.courseId) ?? placeholderCourse(raw.courseId),
      members,
    });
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

  const majorCodes = new Set(
    majorDocs
      .map((m) => (m.majorCode ?? '').toUpperCase())
      .filter((code): code is string => code.length > 0),
  );
  const majorById = new Map(majorDocs.map((m) => [m._id, m.majorCode ?? null]));

  const cohortMajorsBySection = new Map<string, Set<string>>();
  for (const student of studentDocs) {
    const sectionId = student.sectionId;
    if (!sectionId) continue;
    const code = (
      student.majorCode ??
      (student.majorId ? majorById.get(student.majorId) : null) ??
      ''
    ).toUpperCase();
    const set = cohortMajorsBySection.get(sectionId) ?? new Set<string>();
    if (code) set.add(code);
    cohortMajorsBySection.set(sectionId, set);
  }
  // Sections named after a major (e.g. "CS") are dedicated cohorts even when
  // no student rows exist in the clone.
  for (const section of sectionDocs) {
    const name = (section.sectionName ?? '').toUpperCase();
    if (!name || !majorCodes.has(name)) continue;
    const set = cohortMajorsBySection.get(section._id) ?? new Set<string>();
    set.add(name);
    cohortMajorsBySection.set(section._id, set);
  }

  return {
    generation,
    schedules: schedules as AttemptScopedScheduleRow[],
    assignments,
    groups,
    courses: courseMap,
    staff: staffMap,
    requirementsByCourse,
    timeSlots: new Map(slotDocs.map((s) => [s._id, s])),
    sections: sectionMap,
    scope: parseGenerationScope(generation.scope ?? generation.scopeJson),
    cohortMajorsBySection,
    majorCodes,
  };
}
