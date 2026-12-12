// ============================================================================
// lib/generation/publish-validation.ts
//
// Pure publish-time validation for a completed generation draft.
//
// It mirrors the Spring publish checks (TimetableGenerationService.publish,
// validateConflictsForPublish, validateCompletenessForPublish,
// validateCurriculumCoverage) while adding the Phase 2G.32 attempt-integrity
// checks:
//
//   D. integrity: COMPLETED, exact attempt id, PERSISTED/COMPLETED state,
//      attempt-scoped rows, exact expected count/result hash unless the draft
//      was edited after persistence.
//   A. ownership: resolved course/staff references and same-unit ownership.
//   S. scope: every delivered course is inside the persisted semester/section
//      scope; combined-group members are all in scope.
//   C. conflicts: lecturer/section/room overlaps, repeated course delivery,
//      combined-group double scheduling, special/course collisions.
//   P. periods: CMR weekly period count and session-length multiset.
//   R. curriculum: required dedicated-cohort courses have a delivery.
//
// NO database imports, NO I/O. Safe to unit-test with fixtures.
// ============================================================================

import type {
  CourseMeetingRequirementRef,
  CourseRef,
  SectionRef,
  StaffRef,
  TeachingAssignmentRef,
  TimeSlotRef,
} from '../timetable/solver.ts';
import type { AttemptScopedScheduleRow, GenerationDoc } from './worker.ts';
import { computeResultHash } from './result-hash.ts';

export interface PublishValidationIssue {
  code: string;
  message: string;
  severity: 'error' | 'warning';
  scheduleId?: string;
  assignmentId?: string;
}

export interface PublishValidationResult {
  ok: boolean;
  issues: PublishValidationIssue[];
}

/**
 * Course rows carry curriculum ownership (`majorCode`) in MongoDB, but the
 * frozen solver's `CourseRef` intentionally does not. Publish validation needs
 * the owner to check curriculum coverage, so it uses this local extension.
 */
export type PublishCourseRef = CourseRef & { majorCode?: string | null };

export interface PublishGroup {
  _id: string;
  course: PublishCourseRef;
  members: TeachingAssignmentRef[];
}

export interface PublishContext {
  generation: GenerationDoc;
  schedules: AttemptScopedScheduleRow[];
  assignments: TeachingAssignmentRef[];
  groups: Map<string, PublishGroup>;
  courses: Map<string, PublishCourseRef>;
  staff: Map<string, StaffRef>;
  requirementsByCourse: Map<string, CourseMeetingRequirementRef[]>;
  timeSlots: Map<string, TimeSlotRef>;
  sections: Map<string, SectionRef>;
  scope: Map<string, Set<string>> | null;
  /** Section id -> distinct major codes of enrolled students (fallback: name). */
  cohortMajorsBySection: Map<string, Set<string>>;
  majorCodes: Set<string>;
}

function error(
  code: string,
  message: string,
  extra: { scheduleId?: string; assignmentId?: string } = {},
): PublishValidationIssue {
  return { code, message, severity: 'error', ...extra };
}

function warning(
  code: string,
  message: string,
  extra: { scheduleId?: string; assignmentId?: string } = {},
): PublishValidationIssue {
  return { code, message, severity: 'warning', ...extra };
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function slotOrder(slot: TimeSlotRef | undefined): number {
  if (!slot) return 0;
  return slot.displayOrder ?? slot.periodNo;
}

function rowStartOrder(
  row: AttemptScopedScheduleRow,
  slots: Map<string, TimeSlotRef>,
): number {
  return row.startPeriodNo || slotOrder(slots.get(row.startSlotId));
}

function rowEndOrder(
  row: AttemptScopedScheduleRow,
  slots: Map<string, TimeSlotRef>,
): number {
  return row.endPeriodNo || slotOrder(slots.get(row.endSlotId));
}

function overlaps(
  a: AttemptScopedScheduleRow,
  b: AttemptScopedScheduleRow,
  slots: Map<string, TimeSlotRef>,
): boolean {
  if (a.dayOfWeek !== b.dayOfWeek) return false;
  return (
    rowStartOrder(a, slots) <= rowEndOrder(b, slots) &&
    rowStartOrder(b, slots) <= rowEndOrder(a, slots)
  );
}

function intersects(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const set = new Set(a);
  return b.some((v) => set.has(v));
}

function activeCourseRows(schedules: AttemptScopedScheduleRow[]): AttemptScopedScheduleRow[] {
  return schedules.filter(
    (s) => s.scheduleType === 'COURSE' && s.scheduleStatus !== 'CANCELLED',
  );
}

function inScope(
  semesterId: string | null | undefined,
  sectionIds: string[],
  scope: Map<string, Set<string>> | null,
): boolean {
  if (!scope || scope.size === 0) return true;
  if (!semesterId || !scope.has(semesterId)) return false;
  const allowed = scope.get(semesterId);
  if (!allowed || allowed.size === 0) return true;
  return sectionIds.some((id) => allowed.has(id));
}

function assignmentInScope(
  assignment: TeachingAssignmentRef,
  scope: Map<string, Set<string>> | null,
): boolean {
  return inScope(assignment.course.semesterId, [assignment.sectionId], scope);
}

function courseOfRow(
  row: AttemptScopedScheduleRow,
  assignments: Map<string, TeachingAssignmentRef>,
  groups: Map<string, PublishGroup>,
): PublishCourseRef | null {
  if (row.teachingAssignmentId) {
    return assignments.get(row.teachingAssignmentId)?.course ?? null;
  }
  if (row.teachingGroupId) {
    return groups.get(row.teachingGroupId)?.course ?? null;
  }
  return null;
}

function coveredSections(row: AttemptScopedScheduleRow): string[] {
  return row.sectionIds ?? [];
}

function rowLabel(row: AttemptScopedScheduleRow): string {
  return `${row.courseCode || row.scheduleType} (${row.sectionName || '?'}, day ${row.dayOfWeek})`;
}

function rowsForAssignment(
  rows: AttemptScopedScheduleRow[],
  assignmentId: string,
): AttemptScopedScheduleRow[] {
  return rows.filter((r) => r.teachingAssignmentId === assignmentId);
}

function rowsForGroup(
  rows: AttemptScopedScheduleRow[],
  groupId: string,
): AttemptScopedScheduleRow[] {
  return rows.filter((r) => r.teachingGroupId === groupId);
}

function sameOrNestedWindow(
  a: AttemptScopedScheduleRow,
  b: AttemptScopedScheduleRow,
  slots: Map<string, TimeSlotRef>,
): boolean {
  if (a.dayOfWeek !== b.dayOfWeek) return false;
  const aStart = rowStartOrder(a, slots);
  const aEnd = rowEndOrder(a, slots);
  const bStart = rowStartOrder(b, slots);
  const bEnd = rowEndOrder(b, slots);
  return (
    (aStart === bStart && aEnd === bEnd) ||
    (aStart >= bStart && aEnd <= bEnd) ||
    (bStart >= aStart && bEnd <= aEnd)
  );
}

/**
 * Conservative mirror of the Java `sameElectiveGroup` exemption. The frozen
 * solver does not persist its elective-group id on schedule rows, so two
 * non-required courses delivered to the same section in the same (or nested)
 * window are treated as alternative electives. This avoids rejecting a valid
 * solver result while still catching required-course double booking.
 */
function sameElectiveAlternative(
  a: AttemptScopedScheduleRow,
  b: AttemptScopedScheduleRow,
  courses: Map<string, PublishCourseRef>,
  assignments: Map<string, TeachingAssignmentRef>,
  groups: Map<string, PublishGroup>,
  slots: Map<string, TimeSlotRef>,
): boolean {
  if (!sameOrNestedWindow(a, b, slots)) return false;
  if (!intersects(coveredSections(a), coveredSections(b))) return false;
  const ca = courseOfRow(a, assignments, groups);
  const cb = courseOfRow(b, assignments, groups);
  return !!ca && !!cb && ca.isRequired === false && cb.isRequired === false;
}

/**
 * True when two rows are mutually exclusive alternatives of ONE elective block
 * delivered in the SAME window, so they legitimately share one physical room.
 *
 * The solver persists an `electiveGroup` block key on every row of an elective
 * block (see `PlacedSchedule.electiveGroup`). The key is a property of the
 * scheduling unit, so every alternative of a block carries it. A student
 * attends exactly one alternative of a block, so the alternatives are
 * scheduled in the same window and the room allocator gives all of them the
 * same physical room. Such a co-location is NOT a room double-booking and must
 * not block publishing.
 *
 * The precise rule (same block key + same window) is used whenever the rows
 * carry the key. If only one of the two rows carries a key they cannot be two
 * alternatives of the same block, so the co-location is a real double
 * booking. Legacy drafts persisted before the block key existed have no
 * `electiveGroup` at all; for those we fall back to `sameElectiveAlternative`,
 * the conservative heuristic that already backs the lecturer/section
 * exemptions.
 *
 * Rows of DIFFERENT elective blocks, or a required course sharing the room
 * with an elective, are never exempted: those are real double bookings.
 */
function sharesElectiveBlock(
  a: AttemptScopedScheduleRow,
  b: AttemptScopedScheduleRow,
  courses: Map<string, PublishCourseRef>,
  assignments: Map<string, TeachingAssignmentRef>,
  groups: Map<string, PublishGroup>,
  slots: Map<string, TimeSlotRef>,
): boolean {
  const blockA = a.electiveGroup;
  const blockB = b.electiveGroup;

  // LAB sessions (including elective labs) must always use distinct physical
  // laboratory rooms and never share one room at the same period.
  if (a.meetingType === 'LAB' || b.meetingType === 'LAB') return false;

  if (blockA || blockB) {
    // Every row of an elective block carries the key, so a pair where only
    // one row has a key is never two alternatives of the same block.
    if (!blockA || !blockB) return false;
    if (blockA !== blockB) return false;
    if (!sameOrNestedWindow(a, b, slots)) return false;
    // Different sections never share an elective block, so a co-location
    // across disjoint sections is a real double booking.
    const sectionsA = coveredSections(a);
    const sectionsB = coveredSections(b);
    if (
      sectionsA.length > 0 &&
      sectionsB.length > 0 &&
      !intersects(sectionsA, sectionsB)
    ) {
      return false;
    }
    return true;
  }

  // Legacy rows without a block key: fall back to the legacy heuristic.
  return sameElectiveAlternative(a, b, courses, assignments, groups, slots);
}

// ---------------------------------------------------------------------------
// Integrity
// ---------------------------------------------------------------------------

function validateIntegrity(
  context: PublishContext,
  issues: PublishValidationIssue[],
): void {
  const { generation, schedules } = context;

  if (generation.status !== 'COMPLETED') {
    issues.push(
      error(
        'GENERATION_NOT_COMPLETED',
        `Generation ${generation._id} has status '${generation.status}', expected 'COMPLETED'`,
      ),
    );
    return;
  }

  if (!generation.generationAttemptId) {
    issues.push(
      error(
        'NO_ATTEMPT_ID',
        'Generation has no generationAttemptId. Regenerate it before publishing; legacy drafts without attempt fencing cannot be validated.',
      ),
    );
    return;
  }

  if (generation.persistenceStatus !== 'COMPLETED') {
    issues.push(
      error(
        'PERSISTENCE_NOT_COMPLETED',
        `Generation persistence state is '${generation.persistenceStatus ?? 'missing'}', expected 'COMPLETED'`,
      ),
    );
  }

  if (schedules.length === 0) {
    issues.push(error('EMPTY_TIMETABLE', 'Cannot publish an empty timetable'));
    return;
  }

  const seen = new Set<string>();
  for (const row of schedules) {
    if (row.generationId !== generation._id) {
      issues.push(
        error(
          'SCHEDULE_WRONG_GENERATION',
          `Schedule ${row._id} belongs to generation ${row.generationId}, expected ${generation._id}`,
          { scheduleId: row._id },
        ),
      );
    }
    if (row.generationAttemptId !== generation.generationAttemptId) {
      issues.push(
        error(
          'SCHEDULE_WRONG_ATTEMPT',
          `Schedule ${row._id} belongs to attempt ${row.generationAttemptId}, expected ${generation.generationAttemptId}`,
          { scheduleId: row._id },
        ),
      );
    }
    if (seen.has(row._id)) {
      issues.push(
        error('DUPLICATE_SCHEDULE', `Schedule ${row._id} appears twice`, {
          scheduleId: row._id,
        }),
      );
    }
    seen.add(row._id);
    if (row.termId && row.termId !== generation.termId) {
      issues.push(
        error(
          'SCHEDULE_WRONG_TERM',
          `Schedule ${row._id} belongs to term ${row.termId}, expected ${generation.termId}`,
          { scheduleId: row._id },
        ),
      );
    }
  }

  if (generation.editedAfterPersistence) {
    issues.push(
      warning(
        'DRAFT_EDITED_AFTER_PERSISTENCE',
        'Draft was edited after generation. Publishing revalidates every row structurally instead of trusting the original result hash.',
      ),
    );
    return;
  }

  if (generation.expectedScheduleCount !== schedules.length) {
    issues.push(
      error(
        'SCHEDULE_COUNT_MISMATCH',
        `Generation recorded ${generation.expectedScheduleCount ?? 'no'} expected schedules but ${schedules.length} attempt rows exist`,
      ),
    );
  }
  if (
    typeof generation.persistedScheduleCount === 'number' &&
    generation.persistedScheduleCount !== schedules.length
  ) {
    issues.push(
      error(
        'PERSISTED_COUNT_MISMATCH',
        `Generation recorded ${generation.persistedScheduleCount} persisted schedules but ${schedules.length} attempt rows exist`,
      ),
    );
  }
  if (generation.resultHash) {
    const actual = computeResultHash(schedules);
    if (actual !== generation.resultHash) {
      issues.push(
        error(
          'RESULT_HASH_MISMATCH',
          'Attempt rows do not match the result identity recorded at persistence time',
        ),
      );
    }
  } else {
    issues.push(error('NO_RESULT_HASH', 'Generation has no recorded result hash'));
  }
}

// ---------------------------------------------------------------------------
// Structure / ownership / scope
// ---------------------------------------------------------------------------

function validateStructure(
  context: PublishContext,
  issues: PublishValidationIssue[],
): Map<string, TeachingAssignmentRef> {
  const { schedules, assignments, groups, courses, staff, timeSlots, scope } = context;
  const assignmentMap = new Map(assignments.map((a) => [a._id, a]));
  const groupedAssignments = new Set<string>();
  for (const group of groups.values()) {
    for (const member of group.members) groupedAssignments.add(member._id);
  }

  for (const row of schedules) {
    if (row.scheduleStatus === 'CANCELLED') continue;

    if (
      row.dayOfWeek < 1 ||
      row.dayOfWeek > 5
    ) {
      issues.push(
        error('SCHEDULE_OUTSIDE_WEEK', `${rowLabel(row)} is outside Monday-Friday`, {
          scheduleId: row._id,
        }),
      );
    }

    const start = timeSlots.get(row.startSlotId);
    const end = timeSlots.get(row.endSlotId);
    if (!start || !end) {
      issues.push(
        error('SCHEDULE_BAD_SLOT', `${rowLabel(row)} has no valid time slots`, {
          scheduleId: row._id,
        }),
      );
      continue;
    }
    const startOrder = slotOrder(start);
    const endOrder = slotOrder(end);
    if (startOrder < 1 || startOrder > 6 || endOrder < 1 || endOrder > 6) {
      issues.push(
        error('SCHEDULE_SLOT_RANGE', `${rowLabel(row)} uses a slot outside periods 1-6`, {
          scheduleId: row._id,
        }),
      );
    }
    if (startOrder > endOrder) {
      issues.push(
        error('SCHEDULE_SLOT_ORDER', `${rowLabel(row)} starts after it ends`, {
          scheduleId: row._id,
        }),
      );
    }

    if (row.scheduleType !== 'COURSE') {
      if (row.teachingAssignmentId || row.teachingGroupId) {
        issues.push(
          error(
            'SPECIAL_HAS_OWNER',
            `${row.scheduleType} row ${row._id} must not reference a teaching assignment/group`,
            { scheduleId: row._id },
          ),
        );
      }
      continue;
    }

    const hasAssignment = !!row.teachingAssignmentId;
    const hasGroup = !!row.teachingGroupId;
    if (hasAssignment === hasGroup) {
      issues.push(
        error(
          'COURSE_OWNER_INVALID',
          `${rowLabel(row)} requires exactly one of teachingAssignmentId/teachingGroupId`,
          { scheduleId: row._id },
        ),
      );
      continue;
    }

    if (hasAssignment) {
      const assignment = assignmentMap.get(row.teachingAssignmentId!);
      if (!assignment) {
        issues.push(
          error(
            'UNKNOWN_ASSIGNMENT',
            `Schedule ${row._id} references unknown assignment ${row.teachingAssignmentId}`,
            { scheduleId: row._id },
          ),
        );
        continue;
      }
      if (assignment.assignmentStatus === 'CANCELLED') {
        issues.push(
          error(
            'CANCELLED_ASSIGNMENT_SCHEDULED',
            `Schedule ${row._id} references cancelled assignment ${assignment._id}`,
            { scheduleId: row._id, assignmentId: assignment._id },
          ),
        );
      }
      if (groupedAssignments.has(assignment._id)) {
        issues.push(
          error(
            'GROUP_MEMBER_SCHEDULED_INDIVIDUALLY',
            `${rowLabel(row)}: combined-class member assignment ${assignment._id} is scheduled individually`,
            { scheduleId: row._id, assignmentId: assignment._id },
          ),
        );
      }

      const course = courses.get(assignment.courseId) ?? assignment.course;
      const lecturer = staff.get(assignment.staffId) ?? assignment.staff;
      if (!course) {
        issues.push(
          error(
            'UNKNOWN_COURSE',
            `Assignment ${assignment._id} references unknown course ${assignment.courseId}`,
            { scheduleId: row._id, assignmentId: assignment._id },
          ),
        );
      } else if (row.courseCode && row.courseCode !== course.courseCode) {
        issues.push(
          error(
            'SCHEDULE_COURSE_MISMATCH',
            `Schedule ${row._id} says ${row.courseCode} but assignment belongs to ${course.courseCode}`,
            { scheduleId: row._id, assignmentId: assignment._id },
          ),
        );
      }
      if (!lecturer) {
        issues.push(
          error(
            'UNKNOWN_STAFF',
            `Assignment ${assignment._id} references unknown staff ${assignment.staffId}`,
            { scheduleId: row._id, assignmentId: assignment._id },
          ),
        );
      }
      if (course && lecturer) {
        if (course.unitId && lecturer.unitId && course.unitId !== lecturer.unitId) {
          issues.push(
            error(
              'UNIT_MISMATCH',
              `Lecturer ${lecturer.staffName} (unit ${lecturer.unitId}) does not own course ${course.courseCode} (unit ${course.unitId})`,
              { scheduleId: row._id, assignmentId: assignment._id },
            ),
          );
        }
        if (!course.unitId || !lecturer.unitId) {
          issues.push(
            error(
              'UNRESOLVED_UNIT',
              `Assignment ${assignment._id} has an unresolved course/staff unit`,
              { scheduleId: row._id, assignmentId: assignment._id },
            ),
          );
        }
      }
      if (!assignmentInScope(assignment, scope)) {
        issues.push(
          error(
            'OUT_OF_SCOPE_COURSE',
            `${rowLabel(row)} (${course?.courseCode ?? assignment.courseId}) is outside the selected semester/section scope`,
            { scheduleId: row._id, assignmentId: assignment._id },
          ),
        );
      }
    } else {
      const group = groups.get(row.teachingGroupId!);
      if (!group) {
        issues.push(
          error(
            'UNKNOWN_GROUP',
            `Schedule ${row._id} references unknown combined group ${row.teachingGroupId}`,
            { scheduleId: row._id },
          ),
        );
        continue;
      }
      if (group.members.length === 0) {
        issues.push(
          error('EMPTY_GROUP', `Combined group ${group._id} has no members`, {
            scheduleId: row._id,
          }),
        );
      }
      for (const member of group.members) {
        if (!assignmentInScope(member, scope)) {
          issues.push(
            error(
              'CROSS_SEMESTER_GROUP',
              `Combined group ${group._id} contains out-of-scope assignment ${member._id}`,
              { scheduleId: row._id, assignmentId: member._id },
            ),
          );
        }
      }
      if (group.course && row.courseCode && row.courseCode !== group.course.courseCode) {
        issues.push(
          error(
            'SCHEDULE_COURSE_MISMATCH',
            `Schedule ${row._id} says ${row.courseCode} but group belongs to ${group.course.courseCode}`,
            { scheduleId: row._id },
          ),
        );
      }
    }
  }

  return assignmentMap;
}

// ---------------------------------------------------------------------------
// Conflicts
// ---------------------------------------------------------------------------

function validateConflicts(
  context: PublishContext,
  assignmentMap: Map<string, TeachingAssignmentRef>,
  issues: PublishValidationIssue[],
): void {
  const { schedules, courses, groups, timeSlots } = context;
  const rows = activeCourseRows(schedules);

  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i];
      const b = rows[j];
      if (a.dayOfWeek !== b.dayOfWeek) continue;

      const aGroup = a.teachingGroupId;
      const bGroup = b.teachingGroupId;
      if (aGroup && bGroup && aGroup === bGroup) {
        issues.push(
          error(
            'GROUP_REPEATED_SAME_DAY',
            `${rowLabel(a)}: combined group ${aGroup} is scheduled more than once on day ${a.dayOfWeek}`,
            { scheduleId: a._id },
          ),
        );
        continue;
      }

      if (
        a.courseCode &&
        a.courseCode === b.courseCode &&
        intersects(coveredSections(a), coveredSections(b))
      ) {
        issues.push(
          error(
            'COURSE_REPEATED_SAME_DAY',
            `${a.courseCode} is scheduled more than once on day ${a.dayOfWeek} for the same section`,
            { scheduleId: a._id },
          ),
        );
        continue;
      }

      if (!overlaps(a, b, timeSlots)) continue;

      const sharedSections = intersects(coveredSections(a), coveredSections(b));
      const sharedStaff = intersects(a.staffIds ?? [], b.staffIds ?? []);
      const electiveAlternative = sameElectiveAlternative(
        a,
        b,
        courses,
        assignmentMap,
        groups,
        timeSlots,
      );

      if (sharedStaff && !electiveAlternative) {
        issues.push(
          error(
            'LECTURER_CONFLICT',
            `${rowLabel(a)} conflicts with ${rowLabel(b)}: the same lecturer is double-booked`,
            { scheduleId: a._id },
          ),
        );
      } else if (sharedSections && !electiveAlternative) {
        const ca = courseOfRow(a, assignmentMap, groups);
        const cb = courseOfRow(b, assignmentMap, groups);
        if (ca && cb && ca.semesterId && cb.semesterId && ca.semesterId !== cb.semesterId) {
          // Different-semester cohorts may share a room/slot.
          continue;
        }
        issues.push(
          error(
            'SECTION_CONFLICT',
            `${rowLabel(a)} conflicts with ${rowLabel(b)}: the same section is double-booked`,
            { scheduleId: a._id },
          ),
        );
      }

      if (a.roomId && b.roomId && a.roomId === b.roomId) {
        // Alternatives of ONE elective block are mutually exclusive (a student
        // takes exactly one of them) and share a physical room on purpose.
        // That co-location is not a room double-booking.
        const sharesBlock = sharesElectiveBlock(
          a,
          b,
          courses,
          assignmentMap,
          groups,
          timeSlots,
        );
        if (!sharesBlock) {
          issues.push(
            error(
              'ROOM_CONFLICT',
              `${rowLabel(a)} conflicts with ${rowLabel(b)}: room ${a.roomId} is double-booked`,
              { scheduleId: a._id },
            ),
          );
        }
      }
    }
  }

  for (const row of rows) {
    if (row.startSlotId === row.endSlotId) continue;
    const start = timeSlots.get(row.startSlotId);
    const end = timeSlots.get(row.endSlotId);
    if (start && end && slotOrder(start) > slotOrder(end)) {
      issues.push(
        error('SCHEDULE_SLOT_ORDER', `${rowLabel(row)} ends before it starts`, {
          scheduleId: row._id,
        }),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Weekly period completeness
// ---------------------------------------------------------------------------

function validateUnitPeriods(
  issues: PublishValidationIssue[],
  label: string,
  course: PublishCourseRef,
  unitRows: AttemptScopedScheduleRow[],
  requirements: CourseMeetingRequirementRef[],
  timeSlots: Map<string, TimeSlotRef>,
): void {
  const expectedLengths: number[] = [];
  let expectedPeriods = 0;
  const requiredLines: string[] = [];
  for (const requirement of requirements) {
    expectedPeriods += requirement.sessionsPerWeek * requirement.periodsPerSession;
    for (let i = 0; i < requirement.sessionsPerWeek; i++) {
      expectedLengths.push(requirement.periodsPerSession);
    }
    requiredLines.push(
      `${requirement.sessionsPerWeek} session(s) x ${requirement.periodsPerSession} period(s) [${requirement.meetingType}]`,
    );
  }

  const actualLengths: number[] = [];
  let actualPeriods = 0;
  for (const row of unitRows) {
    const length = rowEndOrder(row, timeSlots) - rowStartOrder(row, timeSlots) + 1;
    if (length <= 0) continue;
    actualPeriods += length;
    actualLengths.push(length);
  }

  if (expectedPeriods === 0) {
    if (actualPeriods > 0) {
      issues.push(
        error(
          'CMR_MISSING_BUT_SCHEDULED',
          `${label}: course ${course.courseCode} has no course meeting requirement but ${actualPeriods} period(s) are scheduled`,
        ),
      );
    }
    return;
  }

  expectedLengths.sort((a, b) => a - b);
  actualLengths.sort((a, b) => a - b);
  if (
    actualPeriods !== expectedPeriods ||
    JSON.stringify(actualLengths) !== JSON.stringify(expectedLengths)
  ) {
    issues.push(
      error(
        'WEEKLY_PERIODS_MISMATCH',
        `${label}: required ${expectedPeriods} period(s)/week (${requiredLines.join(', ')}) but scheduled ${actualPeriods} period(s) in ${actualLengths.length} session(s)`,
      ),
    );
  }
}

function validateCompleteness(
  context: PublishContext,
  assignmentMap: Map<string, TeachingAssignmentRef>,
  issues: PublishValidationIssue[],
): void {
  const { schedules, assignments, groups, requirementsByCourse, scope, timeSlots } = context;
  const rows = activeCourseRows(schedules);
  const groupedAssignments = new Set<string>();
  for (const group of groups.values()) {
    for (const member of group.members) groupedAssignments.add(member._id);
  }

  const useScope = !!scope && scope.size > 0;
  const expectedAssignments = useScope
    ? assignments.filter(
        (a) => a.assignmentStatus !== 'CANCELLED' && assignmentInScope(a, scope),
      )
    : assignments.filter((a) => assignmentMap.has(a._id) && rowsForAssignment(rows, a._id).length > 0);

  for (const assignment of expectedAssignments) {
    if (groupedAssignments.has(assignment._id)) continue;
    const course = assignment.course;
    const unitRows = rowsForAssignment(rows, assignment._id);
    validateUnitPeriods(
      issues,
      `Semester ${course.semesterNo ?? '?'} / Section ${assignment.section.sectionName} / ${course.courseCode}`,
      course,
      unitRows,
      requirementsByCourse.get(course._id) ?? [],
      timeSlots,
    );
  }

  for (const group of groups.values()) {
    const inScopeGroup =
      !useScope ||
      group.members.some((m) => assignmentInScope(m, scope)) ||
      rowsForGroup(rows, group._id).length > 0;
    if (!inScopeGroup) continue;

    const unitRows = rowsForGroup(rows, group._id);
    if (useScope && unitRows.length === 0) {
      issues.push(
        error(
          'GROUP_NOT_SCHEDULED',
          `Combined group ${group._id} (${group.course.courseCode}) is in scope but has no scheduled delivery`,
        ),
      );
      continue;
    }
    const sectionNames = group.members
      .map((m) => m.section.sectionName)
      .sort()
      .join(' + ');
    validateUnitPeriods(
      issues,
      `Semester ${group.course.semesterNo ?? '?'} / Section ${sectionNames} / ${group.course.courseCode}`,
      group.course,
      unitRows,
      requirementsByCourse.get(group.course._id) ?? [],
      timeSlots,
    );
  }
}

// ---------------------------------------------------------------------------
// Curriculum coverage
// ---------------------------------------------------------------------------

function intendedProgramme(
  section: SectionRef,
  semesterNo: number,
  majorCodes: Set<string>,
): string {
  const name = section.sectionName?.trim() ?? '';
  if (name && majorCodes.has(name.toUpperCase())) return name.toUpperCase();
  return semesterNo >= 4 ? 'CS' : 'CST';
}

/**
 * Required sections per semester, per authoritative policy:
 *   - Semesters 1-3: A, B, C
 *   - Semesters 4-7: A, B, CT
 *   - Semester 8: no courses
 */
export function getRequiredSections(semesterNo: number): string[] {
  if (semesterNo >= 1 && semesterNo <= 3) return ['A', 'B', 'C'];
  if (semesterNo >= 4 && semesterNo <= 7) return ['A', 'B', 'CT'];
  return [];
}

/**
 * Returns true when the given section is a required section for the given
 * semester number. Returns false for optional sections (e.g. CT in semesters
 * 1-3) and for semesters with no courses (e.g. semester 8).
 */
export function isRequiredSection(semesterNo: number, sectionName: string): boolean {
  return getRequiredSections(semesterNo).includes(sectionName);
}

function validateCurriculumCoverage(
  context: PublishContext,
  assignmentMap: Map<string, TeachingAssignmentRef>,
  issues: PublishValidationIssue[],
): void {
  const { scope, courses, sections, cohortMajorsBySection, majorCodes, schedules, groups } =
    context;
  if (!scope || scope.size === 0) return;

  const coveredByCourse = new Map<string, Set<string>>();
  for (const row of schedules) {
    if (row.scheduleType !== 'COURSE' || row.scheduleStatus === 'CANCELLED') continue;
    const course = courseOfRow(row, assignmentMap, groups);
    if (!course) continue;
    const set = coveredByCourse.get(course._id) ?? new Set<string>();
    for (const sectionId of coveredSections(row)) set.add(sectionId);
    coveredByCourse.set(course._id, set);
  }

  // Build section name -> sectionId lookup from all sections.
  const sectionNameToId = new Map<string, string>();
  for (const [sectionId, section] of sections) {
    sectionNameToId.set(section.sectionName, sectionId);
  }

  for (const [semesterId, sectionIds] of scope.entries()) {
    if (!sectionIds || sectionIds.size === 0) continue;

    // Determine the semester numbers for required courses in this semester.
    const semesterNos = new Set<number>();
    for (const course of courses.values()) {
      if (course.semesterId === semesterId && course.isRequired === true) {
        semesterNos.add(course.semesterNo ?? 0);
      }
    }

    for (const semesterNo of semesterNos) {
      const requiredSections = getRequiredSections(semesterNo);

      for (const requiredSectionName of requiredSections) {
        const requiredSectionId = sectionNameToId.get(requiredSectionName);
        if (!requiredSectionId) continue; // section does not exist

        const section = sections.get(requiredSectionId);
        if (!section) continue;
        const cohort = cohortMajorsBySection.get(requiredSectionId) ?? new Set<string>();
        if (cohort.size !== 1) continue; // mixed-major section is HOD-managed

        for (const course of courses.values()) {
          if (course.semesterId !== semesterId || course.isRequired !== true) continue;
          if (course.semesterNo !== semesterNo) continue;

          const owner = (course.majorCode ?? '').toUpperCase();
          if (!owner) {
            issues.push(
              error(
                'CURRICULUM_OWNER_MISSING',
                `Course ${course.courseCode} has no major code; curriculum ownership is mandatory`,
              ),
            );
            continue;
          }
          const programme = intendedProgramme(section, semesterNo, majorCodes);
          if (owner !== 'CST' && owner !== programme) continue;
          if (!coveredByCourse.get(course._id)?.has(requiredSectionId)) {
            issues.push(
              error(
                'CURRICULUM_GAP',
                `Curriculum gap: Semester ${semesterNo} / Section ${section.sectionName} / ${course.courseCode} (${owner}) is required curriculum but has no scheduled delivery`,
              ),
            );
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function validatePublish(context: PublishContext): PublishValidationResult {
  const issues: PublishValidationIssue[] = [];

  validateIntegrity(context, issues);
  if (issues.some((i) => i.severity === 'error' && i.code === 'GENERATION_NOT_COMPLETED')) {
    return { ok: false, issues };
  }
  if (issues.some((i) => i.severity === 'error' && i.code === 'NO_ATTEMPT_ID')) {
    return { ok: false, issues };
  }
  if (issues.some((i) => i.severity === 'error' && i.code === 'EMPTY_TIMETABLE')) {
    return { ok: false, issues };
  }

  const assignmentMap = validateStructure(context, issues);
  validateConflicts(context, assignmentMap, issues);
  validateCompleteness(context, assignmentMap, issues);
  validateCurriculumCoverage(context, assignmentMap, issues);

  return { ok: !issues.some((i) => i.severity === 'error'), issues };
}

// ---------------------------------------------------------------------------
// Authorization (pure)
// ---------------------------------------------------------------------------

export function checkPublishAuthorization(params: {
  role: 'admin' | 'hod' | string;
  staffId: string | null;
  generation: Pick<GenerationDoc, '_id' | 'generatedByStaffId' | 'generatedByRole'>;
  lobbyMemberIds: string[];
}): { ok: true } | { ok: false; reason: string } {
  if (params.role === 'admin') return { ok: true };
  if (params.role !== 'hod' || !params.staffId) {
    return { ok: false, reason: 'Only HOD or admin can publish generations' };
  }
  const isInitiator =
    params.generation.generatedByRole !== 'admin' &&
    params.generation.generatedByStaffId === params.staffId;
  const isLobbyMember = params.lobbyMemberIds.includes(params.staffId);
  if (!isInitiator && !isLobbyMember) {
    return {
      ok: false,
      reason: 'Only the generation initiator or a member of its timetable lobby can publish this draft',
    };
  }
  return { ok: true };
}
