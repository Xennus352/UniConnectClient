// ============================================================================
// lib/generation/cmr-validation.ts
//
// Pre-solver CMR (course meeting requirement) fragmentation validation.
//
// The goal is to surface structurally impossible or search-hostile CMR shapes
// BEFORE the solver runs, with an explanation and a suggested correction.
//
// This module is pure: it takes the same `SolverInput` the worker/solver will
// use and analyses the same scheduling units the search will place. It never
// writes to the database and never rewrites CMR data.
//
// Severities
// ----------
//   DEFINITE_INVALID — impossible under known hard constraints:
//     • a course has no meeting requirements at all
//     • an invalid requirement row (<= 0 sessions/periods)
//     • a consecutive block longer than the teaching day
//     • more sessions than teaching days (same-course-per-day is hard)
//     • section weekly period load above the 30 period-slot cap
//
//   WARNING — suspicious but not proven impossible:
//     • fragmentation into 3+ separate single-period rows
//     • a course scheduled on all 5 days (no search slack)
//     • a section close to the 30 period-slot cap (>= 28)
//     • an elective group mixing session lengths / needing > 2 windows
//
// A warning never claims infeasibility. Callers must require explicit user
// confirmation before continuing with warnings.
// ============================================================================

import {
  buildUnitsForInput,
  computeSectionPeriodLoads,
  MAX_SLOTS_PER_SECTION,
  type SchedulingUnit,
  type SolverInput,
} from '../timetable/solver.ts';

export type CmrSeverity = 'DEFINITE_INVALID' | 'WARNING';

export interface CmrValidationIssue {
  severity: CmrSeverity;
  /** Stable machine code for the client/test. */
  code: string;
  courseId: string;
  courseCode: string;
  sectionIds: string[];
  meetingTypes: string[];
  requirementIds: string[];
  message: string;
  impact: string;
  suggestion: string;
}

export interface CmrValidationSummary {
  errors: number;
  warnings: number;
  units: number;
  courses: number;
  sections: number;
}

export interface CmrValidationResult {
  status: 'INVALID' | 'WARNING' | 'VALID';
  issues: CmrValidationIssue[];
  summary: CmrValidationSummary;
  checkedAt: string;
}

export interface CmrValidationOptions {
  now?: () => number;
}

const SCHOOL_DAYS = 5;

function courseIdOfUnit(u: SchedulingUnit): string {
  return u.group?.course?._id ?? u.assignment?.courseId ?? u.assignment?.course?._id ?? '?';
}

function courseCodeOfUnitSafe(u: SchedulingUnit): string {
  return u.group?.course?.courseCode ?? u.assignment?.course?.courseCode ?? courseIdOfUnit(u);
}

function sectionName(input: SolverInput, sectionId: string): string {
  return input.sections.get(sectionId)?.sectionName ?? sectionId;
}

function pushIssue(
  issues: CmrValidationIssue[],
  issue: CmrValidationIssue,
): void {
  issues.push(issue);
}

/**
 * Validate CMR structures for one generation scope.
 *
 * Callers must pass the same `SolverInput` (or equivalent) that the solver
 * would receive. The function is read-only and deterministic apart from
 * `checkedAt`.
 */
export function validateCmrForGeneration(
  input: SolverInput,
  options: CmrValidationOptions = {},
): CmrValidationResult {
  const now = options.now ?? Date.now;
  const units = buildUnitsForInput(input);
  const issues: CmrValidationIssue[] = [];

  // Combined-group projection diagnostics → validation issues.
  // INVALID_MEMBERS are genuine data defects (member missing/cancelled/course-mismatch)
  // and are treated as DEFINITE_INVALID. Out-of-scope single-member matches and
  // no-member groups are surfaced as WARNING (acknowledgeable), never silent.
  for (const diag of input.projectionDiagnostics ?? []) {
    if (diag.status === 'INVALID_MEMBERS') {
      pushIssue(issues, {
        severity: 'DEFINITE_INVALID',
        code: 'COMBINED_GROUP_INVALID_MEMBER',
        courseId: diag.courseId,
        courseCode: diag.courseCode ?? diag.courseId,
        sectionIds: diag.effectiveMemberSections.length ? diag.effectiveMemberSections : diag.originalMemberSections,
        meetingTypes: ['LECTURE'],
        requirementIds: [diag.groupId],
        message: `Combined group ${diag.groupName ?? diag.groupId} has invalid member(s): ${diag.issues.join('; ')}.`,
        impact: 'The timetable for this course cannot be built safely until the underlying assignment records are corrected.',
        suggestion: 'Inspect the member assignments for this group (existence, cancelled status, same-course requirement) before generating.',
      });
      continue;
    }
    if (diag.status === 'SINGLE_MEMBER_FALLBACK') {
      pushIssue(issues, {
        severity: 'WARNING',
        code: 'COMBINED_GROUP_SINGLE_MEMBER',
        courseId: diag.courseId,
        courseCode: diag.courseCode ?? diag.courseId,
        sectionIds: diag.effectiveMemberSections,
        meetingTypes: ['LECTURE'],
        requirementIds: [diag.groupId],
        message: `Combined group ${diag.groupName ?? diag.groupId} projected to exactly one member section (${diag.effectiveMemberSections.join('+')}); delivered as a standalone assignment instead of a shared lecture.`,
        impact: 'Sessions are preserved (no silent loss), but the shared-delivery semantics of the group no longer apply for this scope.',
        suggestion: 'Confirm the intended scope; if the other original members should also be scheduled, include their sections.',
      });
      continue;
    }
    if (diag.status === 'OUT_OF_SCOPE_NO_MEMBER') {
      pushIssue(issues, {
        severity: 'WARNING',
        code: 'COMBINED_GROUP_NO_MEMBER_IN_SCOPE',
        courseId: diag.courseId,
        courseCode: diag.courseCode ?? diag.courseId,
        sectionIds: [],
        meetingTypes: ['LECTURE'],
        requirementIds: [diag.groupId],
        message: `Combined group ${diag.groupName ?? diag.groupId}: no member is in the selected scope; this combined class will not be scheduled in this generation.`,
        impact: 'The course will be entirely absent from the timetable unless its members are selected elsewhere.',
        suggestion: 'Select at least one member section of this group, or remove it from the generator input deliberately.',
      });
      continue;
    }
  }

  // Course -> sections and meeting types present in the built units.
  const sectionsByCourse = new Map<string, Set<string>>();
  const meetingTypesByCourse = new Map<string, Set<string>>();
  const courseCodes = new Map<string, string>();
  for (const u of units) {
    const courseId = courseIdOfUnit(u);
    courseCodes.set(courseId, courseCodeOfUnitSafe(u));
    const sections = sectionsByCourse.get(courseId) ?? new Set<string>();
    for (const s of u.sectionIds) sections.add(s);
    sectionsByCourse.set(courseId, sections);
    const types = meetingTypesByCourse.get(courseId) ?? new Set<string>();
    if (u.meetingType) types.add(u.meetingType);
    meetingTypesByCourse.set(courseId, types);
  }

  // Assigned courses contribute their sections even when they have no meeting
  // requirements at all (no scheduling unit is built for them), so a missing
  // CMR is still detected and reported.
  for (const a of input.assignments) {
    const courseId = a.courseId;
    if (!courseCodes.has(courseId)) {
      courseCodes.set(courseId, a.course?.courseCode ?? courseId);
    }
    const sections = sectionsByCourse.get(courseId) ?? new Set<string>();
    sections.add(a.sectionId);
    sectionsByCourse.set(courseId, sections);
  }

  const courseIds = [...sectionsByCourse.keys()].sort();
  const allSections = new Set<string>();
  for (const sections of sectionsByCourse.values()) for (const s of sections) allSections.add(s);

  // -------------------------------------------------------------------------
  // Per-course requirement checks
  // -------------------------------------------------------------------------
  for (const courseId of courseIds) {
    const courseCode = courseCodes.get(courseId) ?? courseId;
    const sectionIds = [...(sectionsByCourse.get(courseId) ?? new Set<string>())].sort();
    const requirements = input.requirementsByCourse.get(courseId) ?? [];
    const meetingTypes = [...(meetingTypesByCourse.get(courseId) ?? new Set<string>())].sort();
    const requirementIds = requirements.map((r) => r._id);

    const base = { courseId, courseCode, sectionIds, meetingTypes, requirementIds };

    if (requirements.length === 0) {
      pushIssue(issues, {
        ...base,
        severity: 'DEFINITE_INVALID',
        code: 'CMR_MISSING',
        message: `Course ${courseCode} is assigned in the selected scope but has no meeting requirements.`,
        impact:
          'The solver would silently place no sessions for this course, producing an incomplete timetable.',
        suggestion:
          'Add meeting requirements for this course (LECTURE/LAB components) before generating, or remove the assignment from the selected scope.',
      });
      continue;
    }

    const invalidRows = requirements.filter(
      (r) => !Number.isFinite(r.sessionsPerWeek) || !Number.isFinite(r.periodsPerSession)
        || r.sessionsPerWeek <= 0 || r.periodsPerSession <= 0,
    );
    if (invalidRows.length > 0) {
      pushIssue(issues, {
        ...base,
        requirementIds: invalidRows.map((r) => r._id),
        severity: 'DEFINITE_INVALID',
        code: 'CMR_INVALID_ROW',
        message: `Course ${courseCode} has meeting requirement row(s) with zero/negative sessions or periods.`,
        impact: 'A zero or negative requirement cannot be scheduled and corrupts capacity arithmetic.',
        suggestion: 'Correct the rows so sessionsPerWeek and periodsPerSession are both at least 1.',
      });
    }

    const tooLong = requirements.filter(
      (r) => r.periodsPerSession > input.timeSlots.length,
    );
    if (tooLong.length > 0) {
      pushIssue(issues, {
        ...base,
        requirementIds: tooLong.map((r) => r._id),
        severity: 'DEFINITE_INVALID',
        code: 'CMR_BLOCK_LONGER_THAN_DAY',
        message: `Course ${courseCode} requires a ${Math.max(...tooLong.map((r) => r.periodsPerSession))}-period consecutive block, but the teaching day only has ${input.timeSlots.length} periods.`,
        impact: 'No consecutive block of that length exists on any day.',
        suggestion: `Split the block into sessions of ${input.timeSlots.length} periods or fewer.`,
      });
    }

    const tooManySessions = requirements.filter(
      (r) => r.sessionsPerWeek > SCHOOL_DAYS,
    );
    if (tooManySessions.length > 0) {
      pushIssue(issues, {
        ...base,
        requirementIds: tooManySessions.map((r) => r._id),
        severity: 'DEFINITE_INVALID',
        code: 'CMR_MORE_SESSIONS_THAN_DAYS',
        message: `Course ${courseCode} requires ${Math.max(...tooManySessions.map((r) => r.sessionsPerWeek))} sessions per week, but a course can meet at most once on each of the ${SCHOOL_DAYS} teaching days.`,
        impact: 'The same-course-per-day hard constraint makes this impossible.',
        suggestion: `Reduce sessions to ${SCHOOL_DAYS} per week or consolidate periods into longer blocks.`,
      });
    }

    const allSinglePeriod = requirements.every((r) => r.periodsPerSession === 1);
    // A course can be fragmented in two ways: several separate 1-period CMR
    // rows, or a single row that asks for several 1-period sessions per week
    // (for example "LECTURE 4x1"). Both mean the same thing to the solver:
    // three or more separate single-period meetings.
    const singlePeriodMeetings = requirements.reduce(
      (sum, r) => sum + (r.periodsPerSession === 1 ? r.sessionsPerWeek : 0),
      0,
    );
    if (allSinglePeriod && singlePeriodMeetings >= 3) {
      pushIssue(issues, {
        ...base,
        severity: 'WARNING',
        code: 'CMR_FRAGMENTED_SINGLE_PERIOD',
        message: `Course ${courseCode} is fragmented into ${singlePeriodMeetings} separate 1-period meeting(s) (${requirements.map((r) => `${r.meetingType} ${r.sessionsPerWeek}x${r.periodsPerSession}`).join(', ')}).`,
        impact:
          'Many short meetings spread the course across the week and can make the search much slower; it is usually schedulable, but may need many backtracks or hit a timeout.',
        suggestion:
          'Where pedagogically appropriate, consolidate into fewer longer blocks (for example 2x2 instead of 4x1) to reduce search difficulty.',
      });
    }

    if (requirements.some((r) => r.sessionsPerWeek === SCHOOL_DAYS)) {
      pushIssue(issues, {
        ...base,
        severity: 'WARNING',
        code: 'CMR_SESSION_EVERY_DAY',
        message: `Course ${courseCode} is scheduled on every teaching day (${SCHOOL_DAYS} sessions/week).`,
        impact: 'There is no day-level slack, so this course has exactly one possible day pattern.',
        suggestion:
          'Confirm this is intended. If not, reduce sessions or allow a longer block to free a day.',
      });
    }
  }

  // -------------------------------------------------------------------------
  // Section capacity checks (identical arithmetic to the solver).
  // The solver runs one semester at a time and section ids are reused across
  // semesters, so the load must be computed per (semester, section) exactly
  // like `checkCapacityPreconditions(semUnits, ...)`.
  // -------------------------------------------------------------------------
  const unitsBySemester = new Map<string, SchedulingUnit[]>();
  for (const u of units) {
    const key = u.semesterId ?? '';
    const arr = unitsBySemester.get(key) ?? [];
    arr.push(u);
    unitsBySemester.set(key, arr);
  }

  const semesterLabels = new Map<string, string>();
  for (const [semId] of unitsBySemester) {
    const sem = semId ? input.semesters.get(semId) : undefined;
    semesterLabels.set(semId, sem ? `Semester ${sem.semesterNo}` : 'Semester ?');
  }

  const sectionScope = new Set<string>();
  for (const [semId, semUnits] of unitsBySemester) {
    const loads = computeSectionPeriodLoads(semUnits);
    const semCourses = courseIds.filter((courseId) => {
      const semesterOfCourse = semUnits.find((u) => courseIdOfUnit(u) === courseId)?.semesterId ?? '';
      return semesterOfCourse === semId;
    });
    for (const load of loads.values()) {
      const label = `${semesterLabels.get(semId) ?? 'Semester ?'} / ${sectionName(input, load.sectionId)}`;
      const affectedCourses = semCourses.filter((courseId) =>
        (sectionsByCourse.get(courseId) ?? new Set<string>()).has(load.sectionId),
      );
      if (load.requiredPeriods > MAX_SLOTS_PER_SECTION) {
        const contributions = [...load.contributions.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8)
          .map(([courseLabel, periods]) => `${courseLabel} ${periods}`)
          .join(', ');
        pushIssue(issues, {
          courseId: affectedCourses[0] ?? '?',
          courseCode: affectedCourses.map((id) => courseCodes.get(id) ?? id).join(', ') || '?',
          sectionIds: [load.sectionId],
          meetingTypes: [],
          requirementIds: [],
          severity: 'DEFINITE_INVALID',
          code: 'CMR_SECTION_OVER_CAPACITY',
          message: `${label} requires ${load.requiredPeriods} period-slots/week, but only ${MAX_SLOTS_PER_SECTION} are available (5 days x 6 periods).`,
          impact: `The section is over capacity by ${load.requiredPeriods - MAX_SLOTS_PER_SECTION} periods/week.${contributions ? ` Largest contributors: ${contributions}.` : ''}`,
          suggestion:
            'Reduce weekly periods for this cohort (shorten a CMR, move a course to another term, or reduce sections) before generating.',
        });
      } else if (load.requiredPeriods >= MAX_SLOTS_PER_SECTION) {
        pushIssue(issues, {
          courseId: affectedCourses[0] ?? '?',
          courseCode: affectedCourses.map((id) => courseCodes.get(id) ?? id).join(', ') || '?',
          sectionIds: [load.sectionId],
          meetingTypes: [],
          requirementIds: [],
          severity: 'WARNING',
          code: 'CMR_SECTION_NEAR_CAPACITY',
          message: `${label} uses all ${load.requiredPeriods} of ${MAX_SLOTS_PER_SECTION} period-slots/week (no free periods).`,
          impact:
            'The section has no slack left, so the solver must find an almost perfectly packed week and may need many backtracks.',
          suggestion:
            'Confirm the load is intended. Freeing even one period significantly improves search.',
        });
      }
      sectionScope.add(`${semId}|${load.sectionId}`);
    }
  }

  // -------------------------------------------------------------------------
  // Elective shared-window consistency
  // -------------------------------------------------------------------------
  const electiveByGroup = new Map<string, SchedulingUnit[]>();
  for (const u of units) {
    if (!u.isElective()) continue;
    const key = `${u.semesterId ?? ''}|${u.electiveGroup ?? ''}`;
    const arr = electiveByGroup.get(key) ?? [];
    arr.push(u);
    electiveByGroup.set(key, arr);
  }

  for (const [key, groupUnits] of electiveByGroup) {
    const sectionIds = [...new Set(groupUnits.flatMap((u) => [...u.sectionIds]))].sort();
    const courses = [...new Set(groupUnits.map((u) => courseIdOfUnit(u)))];
    const courseCodesList = courses.map((id) => courseCodes.get(id) ?? id);
    const requirementIds = [
      ...new Set(courses.flatMap((id) => (input.requirementsByCourse.get(id) ?? []).map((r) => r._id))),
    ];
    const ppsValues = [...new Set(groupUnits.map((u) => u.periodsPerSession))];
    const maxSessions = Math.max(...groupUnits.map((u) => u.sessionsPerWeek));

    const common = {
      courseId: courses[0] ?? '?',
      courseCode: courseCodesList.join(', '),
      sectionIds,
      meetingTypes: [
        ...new Set(
          groupUnits
            .map((u) => (u.meetingType ? String(u.meetingType) : ''))
            .filter((t) => t.length > 0),
        ),
      ],
      requirementIds,
      severity: 'WARNING' as const,
    };

    if (ppsValues.length > 1) {
      pushIssue(issues, {
        ...common,
        code: 'CMR_ELECTIVE_MIXED_SESSION_LENGTH',
        message: `Elective group ${key} mixes session lengths (${ppsValues.join(', ')} periods) across ${courseCodesList.join(', ')}.`,
        impact:
          'Elective co-location uses one shared window length per group, so sessions of the other length cannot be guaranteed the same window.',
        suggestion:
          'Give all courses in the same elective group the same periodsPerSession (for example all 2-period blocks).',
      });
    }

    if (maxSessions > 2) {
      pushIssue(issues, {
        ...common,
        code: 'CMR_ELECTIVE_OVER_TWO_WINDOWS',
        message: `Elective group ${key} needs ${maxSessions} sessions for at least one course, but elective co-location enumerates two shared windows.`,
        impact:
          'Sessions beyond the second cannot be co-located with the group and may be placed without the shared-window guarantee.',
        suggestion: 'Reduce the elective course to at most 2 sessions/week, or model it as a required course.',
      });
    }
  }

  // -------------------------------------------------------------------------
  // Result
  // -------------------------------------------------------------------------
  const errors = issues.filter((i) => i.severity === 'DEFINITE_INVALID').length;
  const warnings = issues.filter((i) => i.severity === 'WARNING').length;
  const status: CmrValidationResult['status'] =
    errors > 0 ? 'INVALID' : warnings > 0 ? 'WARNING' : 'VALID';

  return {
    status,
    issues,
    summary: {
      errors,
      warnings,
      units: units.length,
      courses: courseIds.length,
      sections: sectionScope.size > 0 ? sectionScope.size : allSections.size,
    },
    checkedAt: new Date(now()).toISOString(),
  };
}
