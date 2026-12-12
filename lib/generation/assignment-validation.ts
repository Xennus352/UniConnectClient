// ============================================================================
// lib/generation/assignment-validation.ts
//
// Pre-solver validation of teaching assignments before timetable generation.
//
// Mirrors the Spring Boot TimetableGenerationService ownership and scope rules
// (TimetableGenerationService.java, D:\UniConnect\UniConnectProductionServer).
//
// NO database imports, NO I/O. Pure functions only. Safe to unit test
// without a database.
//
// BUSINESS IDENTITY
// ----------------
// A teaching assignment is identified by courseId + sectionId + termId.
// The LECTURER is not part of the identity: a section is expected to have
// different lecturers for different courses, and two rows for the same
// course+section are a duplicate regardless of who teaches them.
// Nothing here rejects different lecturers on the same section.
//
// Validation rules (blocking):
//   1. Cancelled assignments are excluded.
//   2. Out-of-scope assignments are skipped (not errors).
//   3. In-scope assignment with missing/unresolved staff reference -> error.
//   4. In-scope assignment with missing/unresolved course reference -> error.
//   5. In-scope assignment with missing/null course.unitId -> error.
//   6. In-scope assignment with missing/null staff.unitId -> error.
//   7. In-scope assignment where staff.unitId !== course.unitId -> error.
//   8. Duplicate courseId + sectionId among active, in-scope assignments
//      -> error (the solver would otherwise schedule the course twice).
//   9. Lecturer not active for the selected academic term
//      (see generation/staff-activity.ts) -> error.
//
// Non-blocking warnings:
//   - Nothing currently. Warnings are kept in the result shape for callers.
//
// Migration metadata (neonId, neonAssignmentId) is ignored for logical
// identity; it is source traceability, not business identity.
// ============================================================================

import type { TeachingAssignmentRef } from '../timetable/solver';

export interface ValidationIssue {
  assignmentId: string;
  courseCode?: string;
  sectionId?: string;
  reason: string;
  blocking: boolean;
}

export interface ValidationResult {
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

/** Minimal activity shape shared with generation/staff-activity.ts. */
export interface StaffActivityLike {
  active: boolean;
  status?: string;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Scope equivalence with frozen solver (solver.ts:816-826)
// ---------------------------------------------------------------------------

/**
 * Reproduces the solver's inScope() semantics exactly.
 *
 *   if (scope.size === 0) return true;
 *   const semId = assignment.course.semesterId ?? null;
 *   if (semId === null || !scope.has(semId)) return false;
 *   const sections = scope.get(semId);
 *   return sections == null || sections.size === 0 || sections.has(assignment.sectionId);
 *
 * Here we look up semesterId from courseMap (actual MongoDB documents store
 * courseId, not a nested course object with semesterId).
 */
function assignmentInScope(
  assignment: TeachingAssignmentRef,
  scope: Map<string, Set<string>> | null,
  courseMap: Map<string, { semesterId?: string | null }>,
): boolean {
  if (scope == null || scope.size === 0) return true;

  const course = courseMap.get(assignment.courseId);
  const semId = course?.semesterId ?? null;
  if (semId === null || !scope.has(semId)) return false;

  const sections = scope.get(semId);
  return sections == null || sections.size === 0 || sections.has(assignment.sectionId);
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export function validateAssignmentsForGeneration(
  assignments: TeachingAssignmentRef[],
  scope: Map<string, Set<string>> | null,
  courseMap: Map<string, { semesterId?: string | null; unitId?: string | null; courseCode?: string }>,
  staffMap: Map<string, { unitId?: string | null; staffName?: string }>,
  staffActivity?: Map<string, StaffActivityLike>,
): ValidationResult {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  // Business identity: courseId + sectionId (termId is constant within one
  // generation input because the route filters by generation.termId).
  // The lecturer is deliberately NOT part of this key.
  const seenCourseSection = new Map<string, string>();

  for (const a of assignments) {
    // 1. Exclude cancelled assignments (solver.ts:1347-1349)
    if (a.assignmentStatus === 'CANCELLED') continue;

    // 2. Skip out-of-scope assignments (solver.ts:816-826 semantics)
    if (!assignmentInScope(a, scope, courseMap)) continue;

    const course = courseMap.get(a.courseId);
    const staff = staffMap.get(a.staffId);
    const courseUnitId = course?.unitId ?? null;
    const staffUnitId = staff?.unitId ?? null;
    const courseCode = course?.courseCode ?? a.course?.courseCode ?? a.courseId;

    // 3. Missing course reference
    if (!course) {
      errors.push({
        assignmentId: a._id,
        courseCode,
        sectionId: a.sectionId,
        reason: `Course reference not found for courseId ${a.courseId}`,
        blocking: true,
      });
      continue;
    }

    // 4. Missing staff reference
    if (!staff) {
      errors.push({
        assignmentId: a._id,
        courseCode,
        sectionId: a.sectionId,
        reason: `Staff reference not found for staffId ${a.staffId}`,
        blocking: true,
      });
      continue;
    }

    // 5. Missing/null course unitId
    if (courseUnitId == null) {
      errors.push({
        assignmentId: a._id,
        courseCode,
        sectionId: a.sectionId,
        reason: `Course ${courseCode} has no unitId (unresolved academic unit)`,
        blocking: true,
      });
      continue;
    }

    // 6. Missing/null staff unitId
    if (staffUnitId == null) {
      errors.push({
        assignmentId: a._id,
        courseCode,
        sectionId: a.sectionId,
        reason: `Staff ${staff.staffName ?? a.staffId} has no unitId (unresolved academic unit)`,
        blocking: true,
      });
      continue;
    }

    // 7. Cross-unit ownership (solver.ts:807-814 semantics)
    if (staffUnitId !== courseUnitId) {
      errors.push({
        assignmentId: a._id,
        courseCode,
        sectionId: a.sectionId,
        reason: `Staff ${staff.staffName ?? a.staffId} (unit ${staffUnitId}) not in same unit as course ${courseCode} (unit ${courseUnitId})`,
        blocking: true,
      });
      continue;
    }

    // 8. Duplicate course+section (lecturer-independent). Two rows would make
    //    buildSchedulingUnits place the course twice in the same section.
    const identity = `${a.courseId}|${a.sectionId}`;
    const firstId = seenCourseSection.get(identity);
    if (firstId) {
      errors.push({
        assignmentId: a._id,
        courseCode,
        sectionId: a.sectionId,
        reason:
          `Duplicate teaching assignment: course ${courseCode} is assigned to section ${a.sectionId} more than once ` +
          `(assignment ${firstId} and ${a._id}). Cancel the redundant assignment, then regenerate.`,
        blocking: true,
      });
      continue;
    }
    seenCourseSection.set(identity, a._id);

    // 9. Lecturer must be active for the selected term. Missing activity data
    //    is NOT proof of activity.
    if (staffActivity) {
      const activity = staffActivity.get(a.staffId);
      if (activity && !activity.active) {
        errors.push({
          assignmentId: a._id,
          courseCode,
          sectionId: a.sectionId,
          reason:
            `Staff ${staff.staffName ?? a.staffId} is not active for the selected academic term` +
            (activity.reason ? ` — ${activity.reason}` : ''),
          blocking: true,
        });
      }
    }
  }

  return { errors, warnings };
}
