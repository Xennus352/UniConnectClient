import 'server-only';

// Shared helpers for the academic/curriculum route handlers in this port
// (courses, meeting requirements, time slots, exam types, teaching assignments
// and combined teaching groups). Mirrors the old Spring services, with Mongo as
// the single source of truth. Route handlers import from here instead of
// re-implementing the entity-graph joins.

import { collection, COL, getDb } from '@/lib/mongo';
import { formatAcademicYear } from '@/lib/academic-year';
import { getStaffByEmail, type StaffRow } from '@/lib/academic';
import { resolveAssignmentTermId, type TermDoc } from '@/lib/generation/input-loader';
import type { SessionIdentity } from '@/lib/session';
import type { AssignmentStatus } from '@/components/shared/api';

// ---------------------------------------------------------------------------
// Row types (the exact Mongo document shapes seeded by scripts/seed.mjs)
// ---------------------------------------------------------------------------

export interface CourseRow {
  _id: string;
  unitId: string;
  unitCode?: string;
  courseCode: string;
  courseName: string;
  creditUnit?: number | null;
  majorId?: string | null;
  majorCode?: string | null;
  semesterId?: string | null;
  semesterNo?: number | null;
  isRequired?: boolean;
  displayOrder?: number;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
}

export interface MeetingRequirementRow {
  _id: string;
  courseId: string;
  courseCode?: string;
  meetingType: MeetingTypeValue;
  sessionsPerWeek: number;
  periodsPerSession: number;
}

export interface TimeSlotRow {
  _id: string;
  periodNo: number;
  startTime: string;
  endTime: string;
  displayOrder?: number;
}

export interface ExamTypeRow {
  _id: string;
  examTypeName: string;
}

export interface TeachingAssignmentRow {
  _id: string;
  courseId: string;
  courseCode?: string;
  courseName?: string;
  staffId: string;
  staffNo?: string;
  sectionId: string;
  sectionName?: string;
  termId: string;
  assignmentStatus?: string;
  assignedAt?: Date | string | null;
  assignedByStaffId?: string | null;
}

export interface TeachingGroupMemberRow {
  assignmentId: string;
  staffId: string;
  staffNo: string;
  staffName: string;
  sectionId: string;
  sectionName: string;
  unitId: string;
  unitName: string;
}

export interface TeachingGroupRow {
  _id: string;
  termId: string;
  academicYear?: number | string | null;
  courseId: string;
  courseCode?: string;
  courseName?: string;
  semesterNo?: number | null;
  groupName: string;
  createdAt?: Date | string | null;
  createdByStaffId?: string | null;
  /**
   * Group members. The current shape is a denormalized
   * `TeachingGroupMemberRow`; the 14 seeded/legacy documents store the bare
   * teaching-assignment id instead, so both forms are accepted on read and
   * resolved through `teachingAssignments` (see `normalizeGroupMembers`).
   */
  members?: (TeachingGroupMemberRow | string)[];
}

export interface SectionRow {
  _id: string;
  sectionName: string;
}

export interface OrganizationalUnitRow {
  _id: string;
  unitName?: string;
  unitCode?: string;
}

export interface TermRow {
  _id: string;
  academicYear?: number | string | null;
  status?: string;
  /** Set on exam terms (midterm/final); a base term has none. */
  examTypeId?: string | null;
  startDate?: string | null;
  endDate?: string | null;
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

export function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

export const MEETING_TYPES = ['LECTURE', 'LAB', 'PRACTICAL', 'LISTENING'] as const;
export type MeetingTypeValue = (typeof MEETING_TYPES)[number];

/** AssignmentStatus enum from the old Spring entity (seed uses PENDING). */
export const ASSIGNMENT_STATUSES = new Set(['PENDING', 'ACTIVE', 'COMPLETED', 'CANCELLED']);

interface PositionAssignmentRow {
  staffId: string;
  positionName: string;
  startDate: string;
  endDate?: string | null;
}

/** 'YYYY-MM-DD' (UTC), matching the seeded assignment dates. */
function ymd(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * The signed-in staff member when they hold an active HOD **and** LECTURER
 * position assignment, else null. Mirrors the old `HodAccessService.currentHod()`
 * — it filters assignments by start/end date rather than trusting the
 * denormalised `staff.positions` copy.
 */
export async function currentHod(identity: SessionIdentity): Promise<StaffRow | null> {
  const staff = await getStaffByEmail(identity.email);
  if (!staff) return null;

  const today = ymd(new Date());
  const assignments = await collection<PositionAssignmentRow>(COL.staffPositionAssignments)
    .find({ staffId: staff._id })
    .toArray();
  const active = new Set(
    assignments
      .filter((a) => a.startDate <= today && (!a.endDate || a.endDate >= today))
      .map((a) => a.positionName)
  );
  return active.has('HOD') && active.has('LECTURER') ? staff : null;
}

/**
 * Guard for HOD-scoped writes. `unitId` (when given) additionally requires the
 * HOD to belong to that unit — the old `requireHodForUnit`.
 *
 * Admins are always allowed: this client is a single-admin system and the admin
 * UI manages the same records the HODs do.
 */
export async function requireHodOrAdmin(
  identity: SessionIdentity,
  unitId?: string | null
): Promise<{ ok: true; staff: StaffRow | null } | { ok: false; message: string }> {
  if (identity.role === 'admin') return { ok: true, staff: null };

  const staff = await currentHod(identity);
  if (!staff) return { ok: false, message: 'Only HOD lecturers can perform this action' };
  if (unitId && staff.unitId && staff.unitId !== unitId) {
    return { ok: false, message: 'You can only manage records in your own department' };
  }
  return { ok: true, staff };
}

// ---------------------------------------------------------------------------
// DTO mappers (fields mirror components/shared/api.ts)
// ---------------------------------------------------------------------------

export function courseToDto(course: CourseRow) {
  return {
    courseId: course._id,
    unitId: course.unitId,
    unitCode: course.unitCode ?? '',
    courseCode: course.courseCode,
    courseName: course.courseName,
    creditUnit: course.creditUnit ?? null,
    majorId: course.majorId ?? null,
    majorCode: course.majorCode ?? '',
    semesterId: course.semesterId ?? '',
    semesterNo: course.semesterNo ?? 0,
    isRequired: course.isRequired === true,
    displayOrder: course.displayOrder ?? 0,
  };
}

export function requirementToDto(row: MeetingRequirementRow, courseCodeFallback?: string) {
  return {
    requirementId: row._id,
    courseId: row.courseId,
    courseCode: row.courseCode ?? courseCodeFallback ?? '',
    meetingType: row.meetingType,
    sessionsPerWeek: row.sessionsPerWeek,
    periodsPerSession: row.periodsPerSession,
  };
}

export function timeSlotToDto(slot: TimeSlotRow) {
  return {
    slotId: slot._id,
    periodNo: slot.periodNo,
    startTime: slot.startTime,
    endTime: slot.endTime,
    displayOrder: slot.displayOrder ?? 0,
  };
}

export function examTypeToDto(examType: ExamTypeRow) {
  return {
    examTypeId: examType._id,
    examTypeName: examType.examTypeName,
  };
}

// ---------------------------------------------------------------------------
// Reference joins (course / staff+user / section / term)
// ---------------------------------------------------------------------------

export interface JoinContext {
  courses: Map<string, CourseRow>;
  staff: Map<string, StaffRow>;
  staffEmails: Map<string, string>;
  sections: Map<string, SectionRow>;
  terms: Map<string, TermRow>;
  /** Teaching assignments by id — resolves legacy string-shaped group members. */
  assignments: Map<string, TeachingAssignmentRow>;
  /** Organizational units by id — supplies the unit display name. */
  units: Map<string, OrganizationalUnitRow>;
}

const uniq = (values: (string | null | undefined)[]): string[] =>
  [...new Set(values.filter((v): v is string => !!v))];

export async function loadJoinContext(ids: {
  courseIds?: (string | null | undefined)[];
  staffIds?: (string | null | undefined)[];
  sectionIds?: (string | null | undefined)[];
  termIds?: (string | null | undefined)[];
  assignmentIds?: (string | null | undefined)[];
}): Promise<JoinContext> {
  const courseIds = uniq(ids.courseIds ?? []);
  const assignmentIds = uniq(ids.assignmentIds ?? []);
  const termIds = uniq(ids.termIds ?? []);

  // The assignments are loaded first: their staff/section ids widen the join
  // context so a legacy string-shaped group member can be resolved to the
  // same staff/section/unit that the current object shape carries.
  const assignmentDocs = assignmentIds.length
    ? await collection<TeachingAssignmentRow>(COL.teachingAssignments)
        .find({ _id: { $in: assignmentIds } })
        .toArray()
    : [];

  const staffIds = uniq([
    ...(ids.staffIds ?? []),
    ...assignmentDocs.map((a) => a.staffId),
  ]);
  const sectionIds = uniq([
    ...(ids.sectionIds ?? []),
    ...assignmentDocs.map((a) => a.sectionId),
  ]);

  const [courseDocs, staffDocs, sectionDocs, termDocs] = await Promise.all([
    courseIds.length
      ? collection<CourseRow>(COL.courses).find({ _id: { $in: courseIds } }).toArray()
      : Promise.resolve([]),
    staffIds.length
      ? collection<StaffRow>(COL.staff).find({ _id: { $in: staffIds } }).toArray()
      : Promise.resolve([]),
    sectionIds.length
      ? collection<SectionRow>(COL.sections).find({ _id: { $in: sectionIds } }).toArray()
      : Promise.resolve([]),
    termIds.length
      ? collection<TermRow>(COL.academicTerms).find({ _id: { $in: termIds } }).toArray()
      : Promise.resolve([]),
  ]);

  const userIds = uniq(staffDocs.map((s) => s.userId));
  const userDocs = userIds.length
    ? await collection<{ _id: string; email: string }>(COL.users)
        .find({ _id: { $in: userIds } })
        .toArray()
    : [];
  const emailByUserId = new Map(userDocs.map((u) => [u._id, u.email]));

  // Some staff rows carry only `unitId`; the organizational unit supplies the
  // display name so unit-scoped lists are never blank.
  const unitIds = uniq(staffDocs.map((s) => s.unitId));
  const unitDocs = unitIds.length
    ? await collection<OrganizationalUnitRow>(COL.organizationalUnits)
        .find({ _id: { $in: unitIds } })
        .toArray()
    : [];

  return {
    courses: new Map(courseDocs.map((c) => [c._id, c])),
    staff: new Map(staffDocs.map((s) => [s._id, s])),
    staffEmails: new Map(staffDocs.map((s) => [s._id, emailByUserId.get(s.userId) ?? ''])),
    sections: new Map(sectionDocs.map((s) => [s._id, s])),
    terms: new Map(termDocs.map((t) => [t._id, t])),
    assignments: new Map(assignmentDocs.map((a) => [a._id, a])),
    units: new Map(unitDocs.map((u) => [u._id, u])),
  };
}

/** Unit display name for a staff row: the row's own name, else the unit's. */
export function staffUnitName(staff: StaffRow | undefined, ctx: JoinContext): string {
  if (!staff) return '';
  if (staff.unitName) return staff.unitName;
  return staff.unitId ? (ctx.units.get(staff.unitId)?.unitName ?? '') : '';
}

export function assignmentToDto(assignment: TeachingAssignmentRow, ctx: JoinContext) {
  const course = ctx.courses.get(assignment.courseId);
  const staff = ctx.staff.get(assignment.staffId) ?? null;
  const section = ctx.sections.get(assignment.sectionId);
  const term = ctx.terms.get(assignment.termId);
  return {
    assignmentId: assignment._id,
    courseId: assignment.courseId,
    courseCode: course?.courseCode ?? assignment.courseCode ?? '',
    courseName: course?.courseName ?? assignment.courseName ?? '',
    staffId: assignment.staffId,
    staffNo: staff?.staffNo ?? assignment.staffNo ?? '',
    staffName: staff?.staffName ?? '',
    staffEmail: staff ? ctx.staffEmails.get(staff._id) ?? '' : '',
    unitId: staff?.unitId ?? '',
    unitName: staffUnitName(staff ?? undefined, ctx),
    sectionId: assignment.sectionId,
    sectionName: section?.sectionName ?? assignment.sectionName ?? '',
    termId: assignment.termId,
    academicYear: formatAcademicYear(term?.academicYear),
    assignmentStatus: (assignment.assignmentStatus ?? 'PENDING') as AssignmentStatus,
    assignedAt: iso(assignment.assignedAt) ?? '',
    assignedByStaffId: assignment.assignedByStaffId ?? '',
  };
}

/** The teaching-assignment ids a group refers to, for either member shape. */
export function groupMemberAssignmentIds(
  group: Pick<TeachingGroupRow, 'members'>
): string[] {
  return uniq(
    (group.members ?? []).map((m) =>
      typeof m === 'string' ? m : (m.assignmentId ?? '')
    )
  );
}

/**
 * Resolve the term whose teaching data (assignments and combined classes)
 * belongs to `requestedTermId`.
 *
 * An exam term (midterm/final) is a scheduling window inside an academic
 * year; the teaching assignments and the combined classes themselves live in
 * that year's base term. The generation input loader applies exactly this
 * fallback to assignments, so the read APIs must use the same term — otherwise
 * an exam-term timetable would show no teaching data at all.
 *
 * A term that already owns rows is returned unchanged.
 */
export async function resolveBaseTermId(requestedTermId: string): Promise<string> {
  const [ownAssignments, ownGroups] = await Promise.all([
    collection<TeachingAssignmentRow>(COL.teachingAssignments).countDocuments({
      termId: requestedTermId,
    }),
    collection<TeachingGroupRow>(COL.teachingAssignmentGroups).countDocuments({
      termId: requestedTermId,
    }),
  ]);
  if (ownAssignments > 0 || ownGroups > 0) return requestedTermId;

  const termDoc = await collection<TermDoc>(COL.academicTerms).findOne({
    _id: requestedTermId,
  });
  if (!termDoc) return requestedTermId;

  const fallbackTermId = await resolveAssignmentTermId(getDb(), termDoc);
  if (!fallbackTermId || fallbackTermId === requestedTermId) return requestedTermId;
  return fallbackTermId;
}

/**
 * Resolve a group's members into the current denormalized shape.
 *
 * Legacy documents store the bare teaching-assignment id in `members[]`; the
 * object shape that the create/add-members routes write carries the
 * staff/section/unit display fields. Both are accepted here so a legacy group
 * still reports its real unit (which the HOD "my classes" list and the unit
 * filter depend on). An assignment that no longer exists degrades to an empty
 * member rather than throwing.
 */
export function normalizeGroupMembers(
  group: Pick<TeachingGroupRow, 'members'>,
  ctx: JoinContext
): TeachingGroupMemberRow[] {
  return (group.members ?? []).map((m) => {
    if (typeof m !== 'string') return m;
    const assignment = ctx.assignments.get(m);
    if (!assignment) {
      return {
        assignmentId: m,
        staffId: '',
        staffNo: '',
        staffName: '',
        sectionId: '',
        sectionName: '',
        unitId: '',
        unitName: '',
      };
    }
    return groupMemberFromAssignment(assignment, ctx);
  });
}

export function groupMemberToDto(member: TeachingGroupMemberRow, ctx: JoinContext) {
  const staff = ctx.staff.get(member.staffId);
  const section = ctx.sections.get(member.sectionId);
  return {
    assignmentId: member.assignmentId,
    staffId: member.staffId,
    staffNo: staff?.staffNo ?? member.staffNo ?? '',
    staffName: staff?.staffName ?? member.staffName ?? '',
    sectionId: member.sectionId,
    sectionName: section?.sectionName ?? member.sectionName ?? '',
    unitId: staff?.unitId ?? member.unitId ?? '',
    unitName: staffUnitName(staff, ctx) || member.unitName || '',
  };
}

export function groupToDto(group: TeachingGroupRow, ctx: JoinContext) {
  const course = ctx.courses.get(group.courseId);
  const term = ctx.terms.get(group.termId);
  const academicYear = term?.academicYear ?? group.academicYear;
  const members = normalizeGroupMembers(group, ctx)
    .sort((a, b) => (a.sectionName ?? '').localeCompare(b.sectionName ?? ''))
    .map((m) => groupMemberToDto(m, ctx));
  return {
    groupId: group._id,
    termId: group.termId,
    academicYear: formatAcademicYear(academicYear),
    courseId: group.courseId,
    courseCode: course?.courseCode ?? group.courseCode ?? '',
    courseName: course?.courseName ?? group.courseName ?? '',
    semesterNo: course?.semesterNo ?? group.semesterNo ?? 0,
    groupName: group.groupName,
    createdAt: iso(group.createdAt) ?? '',
    members,
  };
}

/**
 * Denormalized group-member entry for the teachingAssignmentGroups documents
 * (the scheduling side reads these without joins). Keeps assignmentId/staffId
 * accurate and copies staff/section/unit display fields.
 */
export function groupMemberFromAssignment(
  assignment: TeachingAssignmentRow,
  ctx: JoinContext
): TeachingGroupMemberRow {
  const staff = ctx.staff.get(assignment.staffId);
  const section = ctx.sections.get(assignment.sectionId);
  return {
    assignmentId: assignment._id,
    staffId: assignment.staffId,
    staffNo: staff?.staffNo ?? assignment.staffNo ?? '',
    staffName: staff?.staffName ?? '',
    sectionId: assignment.sectionId,
    sectionName: section?.sectionName ?? assignment.sectionName ?? '',
    unitId: staff?.unitId ?? '',
    unitName: staffUnitName(staff, ctx),
  };
}

/** "CS-2256 (A + B + C)" — the Spring TeachingAssignmentGroupService formula. */
export function buildGroupName(courseCode: string, sectionNames: string[]): string {
  return `${courseCode} (${[...sectionNames].sort().join(' + ')})`;
}

// ---------------------------------------------------------------------------
// Meeting-requirement validation (mirrors CourseMeetingRequirementService)
// ---------------------------------------------------------------------------

export interface ParsedMeetingRequirement {
  meetingType: MeetingTypeValue;
  sessionsPerWeek: number;
  periodsPerSession: number;
}

export function parseMeetingRequirement(
  body: unknown
): { ok: true; value: ParsedMeetingRequirement } | { ok: false; message: string } {
  if (!body || typeof body !== 'object') {
    return { ok: false, message: 'Invalid request body' };
  }
  const raw = body as Record<string, unknown>;
  const meetingType = raw.meetingType;
  if (
    meetingType !== 'LECTURE' &&
    meetingType !== 'LAB' &&
    meetingType !== 'PRACTICAL' &&
    meetingType !== 'LISTENING'
  ) {
    return { ok: false, message: 'meetingType must be LECTURE, LAB, PRACTICAL, or LISTENING' };
  }
  const sessionsPerWeek = raw.sessionsPerWeek;
  if (typeof sessionsPerWeek !== 'number' || !Number.isInteger(sessionsPerWeek) || sessionsPerWeek <= 0) {
    return { ok: false, message: 'sessionsPerWeek must be greater than 0' };
  }
  const periodsPerSession = raw.periodsPerSession;
  if (
    typeof periodsPerSession !== 'number' ||
    !Number.isInteger(periodsPerSession) ||
    periodsPerSession <= 0
  ) {
    return { ok: false, message: 'periodsPerSession must be greater than 0' };
  }
  return { ok: true, value: { meetingType, sessionsPerWeek, periodsPerSession } };
}

/** Sum of sessionsPerWeek * periodsPerSession across a course's requirements. */
export async function totalWeeklyPeriods(
  courseId: string,
  excludeRequirementId?: string
): Promise<number> {
  const rows = await collection<MeetingRequirementRow>(COL.courseMeetingRequirements)
    .find({ courseId })
    .toArray();
  return rows
    .filter((r) => r._id !== excludeRequirementId)
    .reduce((sum, r) => sum + (r.sessionsPerWeek ?? 0) * (r.periodsPerSession ?? 0), 0);
}

export const MAX_WEEKLY_PERIODS = 4;

export function overBudgetMessage(courseCode: string): string {
  return (
    `Total weekly periods for course ${courseCode} would exceed ${MAX_WEEKLY_PERIODS} ` +
    `(a course requires exactly ${MAX_WEEKLY_PERIODS} weekly periods across all meeting components)`
  );
}

/** EntityGraph-join helper: load one course or null. */
export async function findCourse(courseId: string): Promise<CourseRow | null> {
  return collection<CourseRow>(COL.courses).findOne({ _id: courseId });
}

// ---------------------------------------------------------------------------
// Course create/update (CourseService)
// ---------------------------------------------------------------------------

export interface ParsedCourse {
  unitId: string;
  courseCode: string;
  courseName: string;
  creditUnit: number;
  majorId: string | null;
  semesterId: string | null;
  isRequired: boolean;
  displayOrder: number;
}

export function parseCourseInput(
  body: unknown
): { ok: true; value: ParsedCourse } | { ok: false; message: string } {
  if (!body || typeof body !== 'object') return { ok: false, message: 'Invalid request body' };
  const raw = body as Record<string, unknown>;

  const unitId = typeof raw.unitId === 'string' ? raw.unitId.trim() : '';
  if (!unitId) return { ok: false, message: 'unitId is required' };

  const courseCode = typeof raw.courseCode === 'string' ? raw.courseCode.trim() : '';
  if (!courseCode) return { ok: false, message: 'Course code is required' };

  const courseName = typeof raw.courseName === 'string' ? raw.courseName.trim() : '';
  if (!courseName) return { ok: false, message: 'Course name is required' };

  const creditUnit = typeof raw.creditUnit === 'number' ? raw.creditUnit : Number(raw.creditUnit);
  if (!Number.isFinite(creditUnit) || creditUnit < 0) {
    return { ok: false, message: 'creditUnit must be a non-negative number' };
  }

  const majorId = typeof raw.majorId === 'string' && raw.majorId ? raw.majorId : null;
  const semesterId = typeof raw.semesterId === 'string' && raw.semesterId ? raw.semesterId : null;
  const isRequired = typeof raw.isRequired === 'boolean' ? raw.isRequired : true;
  const displayOrder =
    typeof raw.displayOrder === 'number' && Number.isFinite(raw.displayOrder)
      ? Math.trunc(raw.displayOrder)
      : 0;

  return {
    ok: true,
    value: { unitId, courseCode, courseName, creditUnit, majorId, semesterId, isRequired, displayOrder },
  };
}

/** Resolve the denormalised display fields a course document carries. */
export async function courseDisplayRefs(
  unitId: string,
  majorId: string | null,
  semesterId: string | null
): Promise<{ unitCode: string; majorCode: string; semesterNo: number }> {
  const [unit, major, semester] = await Promise.all([
    collection<{ _id: string; unitCode?: string }>(COL.organizationalUnits).findOne({ _id: unitId }),
    majorId
      ? collection<{ _id: string; majorCode?: string }>(COL.majors).findOne({ _id: majorId })
      : Promise.resolve(null),
    semesterId
      ? collection<{ _id: string; semesterNo?: number }>(COL.semesters).findOne({ _id: semesterId })
      : Promise.resolve(null),
  ]);
  return {
    unitCode: unit?.unitCode ?? '',
    majorCode: major?.majorCode ?? '',
    semesterNo: semester?.semesterNo ?? 0,
  };
}
