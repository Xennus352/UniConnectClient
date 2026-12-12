import type { V2CombinedClass, V2RoomRef, V2ValidationIssue } from './types';

export interface ValidateCombinedClassInput {
  courseId: string;
  courseCode?: string;
  semesterId: string;
  semesterNo?: number;
  meetingType: string;
  sectionIds: string[];
  staffIds: string[];
  rooms?: readonly V2RoomRef[];
  estimatedCohortSize?: number | null;
}

/**
 * Validate a V2 Combined Class definition.
 *
 * Hard business rules:
 * - Combined Class is allowed ONLY for LECTURE.
 * - Combined Class is strictly REJECTED for LAB, PRACTICAL, and LISTENING.
 * - Must have at least 2 distinct participating sections.
 * - Must have at least 1 valid assigned lecturer.
 * - Must have a valid THEATRE room capacity if rooms & cohort size are provided.
 */
export function validateCombinedClassInput(input: ValidateCombinedClassInput): V2ValidationIssue[] {
  const issues: V2ValidationIssue[] = [];
  const courseCode = input.courseCode ?? input.courseId;

  if (!input.courseId) {
    issues.push({
      code: 'COMBINED_MISSING_COURSE',
      category: 'COMBINED_CLASS',
      message: 'Combined class requires a courseId',
    });
  }
  if (!input.semesterId) {
    issues.push({
      code: 'COMBINED_MISSING_SEMESTER',
      category: 'COMBINED_CLASS',
      message: 'Combined class requires a semesterId',
      courseCode,
    });
  }
  if (input.meetingType !== 'LECTURE') {
    issues.push({
      code: 'COMBINED_NON_LECTURE_FORBIDDEN',
      category: 'COMBINED_CLASS',
      message: `Combined Class is ONLY allowed for LECTURE — "${input.meetingType}" cannot be combined for ${courseCode}`,
      courseCode,
      semesterNo: input.semesterNo,
    });
  }

  const uniqueSections = [...new Set((input.sectionIds ?? []).filter(Boolean))];
  if (uniqueSections.length < 2) {
    issues.push({
      code: 'COMBINED_TOO_FEW_SECTIONS',
      category: 'COMBINED_CLASS',
      message: `Combined Class for ${courseCode} requires at least 2 distinct participating sections`,
      courseCode,
      semesterNo: input.semesterNo,
    });
  }

  const uniqueStaff = [...new Set((input.staffIds ?? []).filter(Boolean))];
  if (uniqueStaff.length < 1) {
    issues.push({
      code: 'COMBINED_NO_LECTURER',
      category: 'COMBINED_CLASS',
      message: `Combined Class for ${courseCode} requires at least 1 assigned lecturer`,
      courseCode,
      semesterNo: input.semesterNo,
    });
  }

  if (input.rooms && input.rooms.length > 0) {
    const activeTheatres = input.rooms.filter((r) => r.isActive && r.roomType === 'THEATRE');
    if (activeTheatres.length === 0) {
      issues.push({
        code: 'COMBINED_NO_THEATRE',
        category: 'COMBINED_CLASS',
        message: `No active THEATRE room (T101/T102) available for Combined Lecture ${courseCode}`,
        courseCode,
        semesterNo: input.semesterNo,
      });
    } else if (
      input.estimatedCohortSize !== null &&
      input.estimatedCohortSize !== undefined &&
      !activeTheatres.some((t) => t.capacity >= input.estimatedCohortSize!)
    ) {
      issues.push({
        code: 'COMBINED_THEATRE_CAPACITY_EXCEEDED',
        category: 'COMBINED_CLASS',
        message: `Combined Lecture ${courseCode} cohort (${input.estimatedCohortSize}) exceeds maximum THEATRE capacity`,
        courseCode,
        semesterNo: input.semesterNo,
      });
    }
  }

  return issues;
}

export function validateCombinedClassRecord(
  cc: V2CombinedClass,
  rooms?: readonly V2RoomRef[],
): V2ValidationIssue[] {
  return validateCombinedClassInput({
    courseId: cc.courseId,
    courseCode: cc.courseCode,
    semesterId: cc.semesterId,
    semesterNo: cc.semesterNo,
    meetingType: cc.meetingType,
    sectionIds: cc.sectionIds,
    staffIds: cc.staffIds,
    rooms,
  });
}
