import type { V2TeachingAssignment, V2ValidationIssue } from './types';

export interface ValidateTeachingAssignmentInput {
  courseId: string;
  courseCode?: string;
  semesterId: string;
  semesterNo?: number;
  sectionId: string;
  sectionName?: string;
  staffIds: string[];
}

/**
 * Validate a V2 Teaching Assignment.
 *
 * IMPORTANT BUSINESS RULE:
 * - Multiple lecturers MAY be assigned to the same (courseId, semesterId, sectionId).
 * - NO co-teaching units are created.
 * - NO 2+2 workload splitting is performed.
 * - Weekly CMR periods are NEVER multiplied by staffIds.length.
 */
export function validateTeachingAssignmentInput(
  input: ValidateTeachingAssignmentInput,
): V2ValidationIssue[] {
  const issues: V2ValidationIssue[] = [];
  const courseCode = input.courseCode ?? input.courseId;

  if (!input.courseId) {
    issues.push({
      code: 'TA_MISSING_COURSE',
      category: 'TEACHING_ASSIGNMENT',
      message: 'Teaching assignment requires a courseId',
    });
  }
  if (!input.semesterId) {
    issues.push({
      code: 'TA_MISSING_SEMESTER',
      category: 'TEACHING_ASSIGNMENT',
      message: 'Teaching assignment requires a semesterId',
      courseCode,
    });
  }
  if (!input.sectionId) {
    issues.push({
      code: 'TA_MISSING_SECTION',
      category: 'TEACHING_ASSIGNMENT',
      message: 'Teaching assignment requires a sectionId',
      courseCode,
    });
  }
  const uniqueStaff = [...new Set((input.staffIds ?? []).filter(Boolean))];
  if (uniqueStaff.length === 0) {
    issues.push({
      code: 'TA_MISSING_LECTURER',
      category: 'TEACHING_ASSIGNMENT',
      message: `Teaching assignment for ${courseCode} (${input.sectionName ?? input.sectionId}) requires at least one lecturer`,
      courseCode,
      semesterNo: input.semesterNo,
    });
  }
  return issues;
}

/**
 * Merge and deduplicate assigned lecturers for a scheduling unit without creating
 * separate units or splitting weekly periods.
 */
export function mergeAssignedLecturers(
  assignments: readonly V2TeachingAssignment[],
  fallbackStaffIds: readonly string[] = [],
  fallbackStaffNames: readonly string[] = [],
): { staffIds: string[]; staffNames: string[] } {
  const idToName = new Map<string, string>();
  for (let i = 0; i < fallbackStaffIds.length; i++) {
    const id = fallbackStaffIds[i];
    if (id && !idToName.has(id)) {
      idToName.set(id, fallbackStaffNames[i] ?? id);
    }
  }
  for (const ta of assignments) {
    for (let i = 0; i < ta.staffIds.length; i++) {
      const id = ta.staffIds[i];
      if (id && !idToName.has(id)) {
        idToName.set(id, ta.staffNames[i] ?? id);
      }
    }
  }
  const sortedIds = [...idToName.keys()].sort();
  return {
    staffIds: sortedIds,
    staffNames: sortedIds.map((id) => idToName.get(id) ?? id),
  };
}
