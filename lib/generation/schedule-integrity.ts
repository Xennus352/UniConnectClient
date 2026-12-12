// ============================================================================
// lib/generation/schedule-integrity.ts
//
// Independent post-solve / pre-promotion schedule integrity checker.
//
// This module deliberately does NOT import the solver's ConflictGrid,
// canPlace(), staffElectiveAllows() or any other solver conflict helper. It
// reconstructs lecturer occupancy directly from the final schedule rows and
// applies the approved exception rule from first principles:
//
//   A lecturer may occupy a slot at most once, except when every delivery in
//   that slot is a non-combined, non-required LECTURE in the exact same
//   section, the exact same semester and the exact same day/start/end window.
//
// Required, combined and LAB rows always block. Any other-section, other-group
// or partial-window overlap is a hard failure.
// ============================================================================

import type { SolverInput } from '../timetable/solver';

/** Structural subset shared by solver output, staging rows and persisted rows. */
export interface IntegrityScheduleRow {
  _id?: string | null;
  generationAttemptId?: string | null;
  scheduleType?: string | null;
  meetingType?: string | null;
  staffIds?: string[] | null;
  dayOfWeek?: number | null;
  startPeriodNo?: number | null;
  endPeriodNo?: number | null;
  sectionIds?: string[] | null;
  semesterId?: string | null;
  courseCode?: string | null;
  teachingAssignmentId?: string | null;
  teachingGroupId?: string | null;
  /**
   * Room fields are intentionally not used for lecturer occupancy. They are
   * accepted here so a caller can prove that room allocation cannot mask a
   * staff double-booking.
   */
  roomId?: string | null;
  roomNumber?: string | null;
  building?: string | null;
}

export interface IntegrityAssignmentInfo {
  isRequired: boolean;
  semesterId: string | null;
  sectionId: string;
  courseCode: string;
}

export interface ScheduleIntegrityContext {
  assignments: Map<string, IntegrityAssignmentInfo>;
  combinedGroupIds: Set<string>;
}

export type IntegrityIssueCode =
  | 'STAFF_DOUBLE_BOOKED'
  | 'INVALID_COURSE_ROW'
  | 'UNKNOWN_ASSIGNMENT'
  | 'DUPLICATE_COURSE_ROW';

export interface ScheduleIntegrityIssue {
  code: IntegrityIssueCode;
  message: string;
  staffId?: string;
  day?: number;
  period?: number;
  rowIds?: string[];
}

export interface ScheduleIntegrityResult {
  ok: boolean;
  checkedRows: number;
  checkedStaffSlots: number;
  issues: ScheduleIntegrityIssue[];
}

interface OccupancyClaim {
  rowId: string;
  staffId: string;
  day: number;
  period: number;
  start: number;
  end: number;
  sectionKey: string | null;
  semesterId: string | null;
  courseCode: string;
  meetingType: string | null;
  teachingAssignmentId: string | null;
  teachingGroupId: string | null;
  isRequired: boolean | null;
  isCombined: boolean;
  coLocationEligible: boolean;
}

/**
 * Build the immutable policy context from the same solver input that produced
 * the rows. The checker itself never consults the solver.
 */
export function buildScheduleIntegrityContext(input: SolverInput): ScheduleIntegrityContext {
  const assignments = new Map<string, IntegrityAssignmentInfo>();
  for (const assignment of input.assignments) {
    assignments.set(assignment._id, {
      isRequired: assignment.course.isRequired === true,
      semesterId: assignment.course.semesterId ?? null,
      sectionId: assignment.sectionId,
      courseCode: assignment.course.courseCode,
    });
  }
  return {
    assignments,
    combinedGroupIds: new Set(input.groupMembersByGroup.keys()),
  };
}

function rowIdOf(row: IntegrityScheduleRow, index: number): string {
  return typeof row._id === 'string' && row._id.length > 0
    ? row._id
    : `row-${index}`;
}

function uniqueStaffIds(row: IntegrityScheduleRow): string[] {
  return [...new Set((row.staffIds ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0))];
}

function isCourseRow(row: IntegrityScheduleRow): boolean {
  return row.scheduleType === 'COURSE';
}

function isValidPeriod(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 20;
}

/**
 * Validate lecturer occupancy and row consistency from final schedule rows.
 *
 * `rows` may be solver output, attempt-scoped staging rows or persisted rows;
 * only the structural fields above are read. The result is deterministic and
 * independent of the solver's internal grid.
 */
export function validateScheduleIntegrity(
  rows: readonly IntegrityScheduleRow[],
  context: ScheduleIntegrityContext,
): ScheduleIntegrityResult {
  const issues: ScheduleIntegrityIssue[] = [];
  const occupancy = new Map<string, OccupancyClaim[]>();
  const duplicateKeys = new Map<string, string[]>();
  let checkedRows = 0;

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (!isCourseRow(row)) continue;
    checkedRows++;
    const rowId = rowIdOf(row, index);

    const day = row.dayOfWeek;
    const start = row.startPeriodNo;
    const end = row.endPeriodNo;
    const staffIds = uniqueStaffIds(row);
    const sectionIds = (row.sectionIds ?? []).filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );
    const semesterId = row.semesterId ?? null;
    const meetingType = row.meetingType ?? null;
    const courseCode = row.courseCode ?? '?';
    const teachingAssignmentId = row.teachingAssignmentId ?? null;
    const teachingGroupId = row.teachingGroupId ?? null;

    if (
      !isValidPeriod(day) ||
      day > 7 ||
      !isValidPeriod(start) ||
      !isValidPeriod(end) ||
      end < start ||
      staffIds.length === 0 ||
      sectionIds.length === 0 ||
      semesterId === null
    ) {
      issues.push({
        code: 'INVALID_COURSE_ROW',
        message:
          `Course row ${rowId} (${courseCode}) has an invalid day/period/staff/section/semester shape ` +
          `(day=${String(day)}, start=${String(start)}, end=${String(end)}, ` +
          `staff=${staffIds.length}, sections=${sectionIds.length}, semester=${String(semesterId)}).`,
        rowIds: [rowId],
      });
      continue;
    }

    const assignmentInfo = teachingAssignmentId
      ? context.assignments.get(teachingAssignmentId)
      : undefined;
    if (teachingAssignmentId && !assignmentInfo) {
      issues.push({
        code: 'UNKNOWN_ASSIGNMENT',
        message:
          `Course row ${rowId} (${courseCode}) references unknown teaching assignment ` +
          `${teachingAssignmentId}; elective status cannot be verified.`,
        rowIds: [rowId],
      });
      continue;
    }
    if (!teachingAssignmentId && !teachingGroupId) {
      issues.push({
        code: 'INVALID_COURSE_ROW',
        message:
          `Course row ${rowId} (${courseCode}) has neither a teaching assignment nor a ` +
          'teaching group; it cannot be classified as required/elective/combined.',
        rowIds: [rowId],
      });
      continue;
    }

    const isCombined =
      teachingGroupId !== null ||
      (teachingAssignmentId !== null && context.combinedGroupIds.has(teachingAssignmentId));

    if (assignmentInfo) {
      if (semesterId !== assignmentInfo.semesterId) {
        issues.push({
          code: 'INVALID_COURSE_ROW',
          message:
            `Course row ${rowId} (${courseCode}) semester ${semesterId} does not match ` +
            `assignment semester ${String(assignmentInfo.semesterId)}.`,
          rowIds: [rowId],
        });
        continue;
      }
      if (!sectionIds.includes(assignmentInfo.sectionId)) {
        issues.push({
          code: 'INVALID_COURSE_ROW',
          message:
            `Course row ${rowId} (${courseCode}) section ${sectionIds.join('+')} does not ` +
            `contain assignment section ${assignmentInfo.sectionId}.`,
          rowIds: [rowId],
        });
        continue;
      }
    }

    const sectionKey = sectionIds.length === 1 ? sectionIds[0] : null;
    const isRequired = isCombined ? true : (assignmentInfo?.isRequired ?? null);
    const coLocationEligible =
      !isCombined &&
      isRequired === false &&
      meetingType === 'LECTURE' &&
      sectionKey !== null;

    // Duplicate delivery detection: the same assignment/group, section, day,
    // window, meeting type and staff set must not appear twice.
    const duplicateKey = [
      teachingGroupId ?? teachingAssignmentId ?? '?',
      sectionIds.slice().sort().join('+'),
      day,
      start,
      end,
      meetingType ?? '',
      staffIds.slice().sort().join(','),
    ].join('|');
    const duplicateRows = duplicateKeys.get(duplicateKey) ?? [];
    duplicateRows.push(rowId);
    duplicateKeys.set(duplicateKey, duplicateRows);

    for (const staffId of staffIds) {
      for (let period = start; period <= end; period++) {
        const key = `${staffId}|${day}|${period}`;
        const claims = occupancy.get(key) ?? [];
        claims.push({
          rowId,
          staffId,
          day,
          period,
          start,
          end,
          sectionKey,
          semesterId,
          courseCode,
          meetingType,
          teachingAssignmentId,
          teachingGroupId,
          isRequired,
          isCombined,
          coLocationEligible,
        });
        occupancy.set(key, claims);
      }
    }
  }

  for (const rowIds of duplicateKeys.values()) {
    if (rowIds.length <= 1) continue;
    issues.push({
      code: 'DUPLICATE_COURSE_ROW',
      message: `Duplicate course delivery rows: ${rowIds.join(', ')}.`,
      rowIds,
    });
  }

  let checkedStaffSlots = 0;
  for (const [key, claims] of occupancy) {
    if (claims.length <= 1) continue;
    checkedStaffSlots++;
    const [staffId, dayText, periodText] = key.split('|');
    const day = Number(dayText);
    const period = Number(periodText);

    // All claims in one staff/time slot must be the exact approved elective
    // co-location: every claim LECTURE, non-combined, non-required, same
    // single section, same semester and the exact same start/end window.
    const first = claims[0];
    const violation =
      claims.some((claim) => !claim.coLocationEligible) ||
      claims.some((claim) => claim.meetingType !== 'LECTURE') ||
      claims.some((claim) => claim.isCombined) ||
      claims.some((claim) => claim.sectionKey === null || claim.sectionKey !== first.sectionKey) ||
      claims.some((claim) => claim.semesterId !== first.semesterId) ||
      claims.some((claim) => claim.start !== first.start || claim.end !== first.end);

    if (violation) {
      const rowIds = [...new Set(claims.map((claim) => claim.rowId))];
      const detail = claims
        .map(
          (claim) =>
            `${claim.rowId} (${claim.courseCode}, ${claim.meetingType ?? '?'}, ` +
            `${claim.sectionKey ?? 'multi-section'}, required=${String(claim.isRequired)}, ` +
            `combined=${claim.isCombined}, ${claim.start}-${claim.end})`,
        )
        .join(' | ');
      issues.push({
        code: 'STAFF_DOUBLE_BOOKED',
        message:
          `Lecturer ${staffId} is double-booked on day ${day} period ${period}: ${detail}.`,
        staffId,
        day,
        period,
        rowIds,
      });
    }
  }

  return {
    ok: issues.length === 0,
    checkedRows,
    checkedStaffSlots,
    issues,
  };
}

/** Compact multi-line report suitable for a generation failureReport. */
export function formatIntegrityIssues(result: ScheduleIntegrityResult, limit = 10): string {
  const shown = result.issues.slice(0, limit);
  const lines = shown.map((issue) => `- [${issue.code}] ${issue.message}`);
  if (result.issues.length > shown.length) {
    lines.push(`- ... and ${result.issues.length - shown.length} more integrity issue(s).`);
  }
  return lines.join('\n');
}
