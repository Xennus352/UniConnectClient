// ============================================================================
// Generation orchestration — shared entry point for timetable generation.
//
// Used by:
//   • POST /api/timetable-lobbies/[lobbyId]/generate   (lobby-led generation)
//   • POST /api/generations/[generationId]/generate    (direct generation)
//
// This module is pure where possible:
//   • prepareSolverInput()      — raw DB documents → SolverInput (no DB)
//   • mapPlacedSchedulesToRows() — PlacedSchedule[] → ClassScheduleRow[] (no DB)
//
// The async orchestrateGeneration() loads data from MongoDB, calls the
// frozen solver (lib/timetable/solver.ts), and returns the result.
// Route handlers are responsible for: claim, persistence, status transitions,
// and realtime events. This module never writes to the database.
// ============================================================================

import {
  solveTimetable,
  type SolverInput,
  type SolverConfig,
  type SolverResult,
  type PlacedSchedule,
  type TeachingAssignmentRef,
  type TeachingAssignmentGroupMemberRef,
  type CourseMeetingRequirementRef,
  type TimeSlotRef,
  type SemesterRef,
  type SectionRef,
} from '../timetable/solver.ts';
import type { ClassScheduleRow } from '../timetable.ts';

// `newId`/`nowMs` are intentionally not imported from '@/lib/mongo': this module
// must stay runnable outside Next.js (dispatcher/tests). Use the platform UUID.

// ---------------------------------------------------------------------------
// Input assembly (pure)
// ---------------------------------------------------------------------------

/**
 * Build a SolverInput from already-loaded raw documents.
 * Pure — no database access. Safe to unit test with synthetic fixtures.
 */
export function prepareSolverInput({
  generationId,
  scope,
  assignments,
  groupMembersByGroup,
  requirementsByCourse,
  timeSlots,
  semesters,
  sections,
}: {
  generationId: string;
  scope: Map<string, Set<string>> | null;
  assignments: TeachingAssignmentRef[];
  groupMembersByGroup: Map<string, TeachingAssignmentGroupMemberRef[]>;
  requirementsByCourse: Map<string, CourseMeetingRequirementRef[]>;
  timeSlots: TimeSlotRef[];
  semesters: Map<string, SemesterRef>;
  sections: Map<string, SectionRef>;
}): SolverInput {
  return {
    generationId,
    scope,
    assignments,
    groupMembersByGroup,
    requirementsByCourse,
    timeSlots,
    semesters,
    sections,
  };
}

/**
 * Map PlacedSchedule[] (solver output) to ClassScheduleRow[] (Mongo rows).
 * Pure — no database access. Safe to unit test with synthetic fixtures.
 *
 * Every row carries generationAttemptId so the active-attempt read rule can
 * filter schedules by the owning claim.
 */
export function mapPlacedSchedulesToRows(
  schedules: PlacedSchedule[],
  generationId: string,
  generationAttemptId: string,
  now: Date | string = new Date().toISOString(),
): ClassScheduleRow[] {
  return schedules.map((s) => ({
    _id: crypto.randomUUID(),
    generationId,
    generationAttemptId,
    teachingAssignmentId: s.teachingAssignmentId,
    teachingGroupId: s.teachingGroupId,
    dayOfWeek: s.dayOfWeek,
    startSlotId: s.startSlotId,
    endSlotId: s.endSlotId,
    startPeriodNo: s.startPeriodNo,
    endPeriodNo: s.endPeriodNo,
    scheduleStatus: s.scheduleStatus,
    scheduleType: s.scheduleType,
    meetingType: s.meetingType,
    courseCode: s.courseCode,
    courseName: s.courseName,
    staffName: s.staffName,
    staffIds: s.staffIds,
    staffNames: s.staffIds.length ? [s.staffName] : [],
    sectionName: s.sectionName,
    sectionIds: s.sectionIds,
    sections: s.sectionIds,
    semesterId: s.semesterId,
    semesterNo: s.semesterNo ?? 0,
    createdAt: now,
  }));
}

// ---------------------------------------------------------------------------
// Async orchestration (loads from MongoDB, calls solver)
// ---------------------------------------------------------------------------

export interface OrchestratorDeps {
  /** Load teaching assignments for a term, non-cancelled. */
  loadAssignments: (termId: string) => Promise<TeachingAssignmentRef[]>;
  /** Load group members for a term, pre-scoped, non-cancelled. */
  loadGroupMembers: (termId: string) => Promise<Map<string, TeachingAssignmentGroupMemberRef[]>>;
  /** Load CMRs for participating courses. */
  loadRequirements: (courseIds: string[]) => Promise<Map<string, CourseMeetingRequirementRef[]>>;
  /** Load time slots sorted by displayOrder. */
  loadTimeSlots: () => Promise<TimeSlotRef[]>;
  /** Load semesters. */
  loadSemesters: () => Promise<Map<string, SemesterRef>>;
  /** Load sections. */
  loadSections: () => Promise<Map<string, SectionRef>>;
}

/**
 * Orchestrate a generation: load input data, call the solver, return the
 * result. Does NOT write to the database — route handlers handle persistence.
 *
 * Pure with respect to the solver: given the same inputs, produces the same
 * output (modulo injected clock/randomness).
 */
export async function orchestrateGeneration(
  generationId: string,
  termId: string,
  scope: Map<string, Set<string>> | null,
  deps: OrchestratorDeps,
  config: SolverConfig = {},
): Promise<SolverResult> {
  const [assignments, groupMembersByGroup, timeSlots, semesters, sections] =
    await Promise.all([
      deps.loadAssignments(termId),
      deps.loadGroupMembers(termId),
      deps.loadTimeSlots(),
      deps.loadSemesters(),
      deps.loadSections(),
    ]);

  // Build courseId → CMR map from all assignment courses
  const allCourseIds = assignments.map((a) => a.courseId);
  const courseIds = allCourseIds.filter((id, i, arr) => arr.indexOf(id) === i);
  const requirementsByCourse = await deps.loadRequirements(courseIds);

  const input: SolverInput = prepareSolverInput({
    generationId,
    scope,
    assignments,
    groupMembersByGroup,
    requirementsByCourse,
    timeSlots,
    semesters,
    sections,
  });

  return solveTimetable(input, config);
}
