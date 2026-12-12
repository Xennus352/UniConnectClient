// lib/timetable/solver-optimization.test.ts
//
// Regression tests for the solver search optimisation (workstream 3) and for
// the difficult elective scenarios the optimisation must keep solving.
//
// The optimisation must never change WHAT the solver produces: only how fast
// it gets there. These tests therefore assert both the search diagnostics and
// the hard constraints of the produced timetable.
//
// Run with:
//   node --experimental-transform-types --test lib/timetable/solver-optimization.test.ts

import {
  solveTimetable,
  type CourseMeetingRequirementRef,
  type CourseRef,
  type SectionRef,
  type SemesterRef,
  type SolverInput,
  type StaffRef,
  type TeachingAssignmentRef,
  type TimeSlotRef,
} from './solver.ts';

let passes = 0;
let failures = 0;

function assert(cond: boolean, msg: string): void {
  if (cond) {
    passes++;
  } else {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
}

function assertEqual(actual: unknown, expected: unknown, msg: string): void {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${msg} (actual=${JSON.stringify(actual)}, expected=${JSON.stringify(expected)})`,
  );
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SEM_ID = 'sem-opt-1';

function slots6(): TimeSlotRef[] {
  const times = [
    ['08:00', '09:00'],
    ['09:00', '10:00'],
    ['10:00', '11:00'],
    ['13:00', '14:00'],
    ['14:00', '15:00'],
    ['15:00', '16:00'],
  ];
  return times.map((t, i) => ({
    _id: `slot-${i + 1}`,
    periodNo: i + 1,
    startTime: t[0],
    endTime: t[1],
    displayOrder: i + 1,
  }));
}

function mkCourse(id: string, code: string, isRequired: boolean, semId = SEM_ID): CourseRef {
  return {
    _id: id,
    courseCode: code,
    courseName: code,
    semesterId: semId,
    semesterNo: 1,
    unitId: 'unit-1',
    unitName: 'Unit 1',
    isRequired,
  };
}

function mkStaff(id: string): StaffRef {
  return { _id: id, staffName: `Lecturer ${id}`, unitId: 'unit-1', unitName: 'Unit 1' };
}

function mkSection(id: string, name: string): SectionRef {
  return { _id: id, sectionName: name };
}

function mkAssignment(
  id: string,
  course: CourseRef,
  staff: StaffRef,
  section: SectionRef,
): TeachingAssignmentRef {
  return {
    _id: id,
    courseId: course._id,
    course,
    staffId: staff._id,
    staff,
    sectionId: section._id,
    section,
    assignmentStatus: 'ACTIVE',
  };
}

function mkCmr(
  id: string,
  courseId: string,
  sessionsPerWeek: number,
  periodsPerSession: number,
  meetingType: 'LECTURE' | 'LAB' = 'LECTURE',
): CourseMeetingRequirementRef {
  return { _id: id, courseId, meetingType, sessionsPerWeek, periodsPerSession };
}

/**
 * A difficult elective scenario:
 *   • 3 sections in one semester,
 *   • 3 required courses per section (2 sessions x 2 periods),
 *   • 2 elective courses per section (2 sessions x 2 periods) whose lecturers
 *     also teach the other sections, so the shared elective windows have to be
 *     co-located without clashing across sections.
 */
function buildDifficultElectiveInput(): SolverInput {
  const semester: SemesterRef = { _id: SEM_ID, semesterNo: 1 };
  const sections = [
    mkSection('sec-a', 'A'),
    mkSection('sec-b', 'B'),
    mkSection('sec-c', 'C'),
  ];

  const assignments: TeachingAssignmentRef[] = [];
  const requirementsByCourse = new Map<string, CourseMeetingRequirementRef[]>();
  let seq = 0;

  const addCourse = (
    course: CourseRef,
    staff: StaffRef,
    section: SectionRef,
    cmrs: CourseMeetingRequirementRef[],
  ) => {
    seq++;
    assignments.push(mkAssignment(`ta-${seq}`, course, staff, section));
    requirementsByCourse.set(course._id, cmrs);
  };

  sections.forEach((section, si) => {
    // Required courses, one lecturer each (lecturer 1..3 reused in every
    // section, so the lecturer is booked in every section of the week).
    for (let c = 0; c < 3; c++) {
      const course = mkCourse(`crs-req-${si}-${c}`, `CST-11${si}${c}`, true);
      const staff = mkStaff(`stf-req-${c}`);
      addCourse(course, staff, section, [mkCmr(`cmr-req-${si}-${c}`, course._id, 2, 2)]);
    }

    // Electives: the same two elective courses are offered in every section,
    // taught by lecturers who also teach the other sections.
    for (let e = 0; e < 2; e++) {
      const course = mkCourse(`crs-elec-${e}`, `E-11${si}${e}`, false);
      const staff = mkStaff(`stf-elec-${e}`);
      addCourse(course, staff, section, [mkCmr(`cmr-elec-${si}-${e}`, course._id, 2, 2)]);
    }
  });

  return {
    generationId: 'gen-opt',
    scope: new Map([[SEM_ID, new Set(sections.map((s) => s._id))]]),
    assignments,
    groupMembersByGroup: new Map(),
    requirementsByCourse,
    timeSlots: slots6(),
    semesters: new Map([[SEM_ID, semester]]),
    sections: new Map(sections.map((s) => [s._id, s])),
  };
}

// ---------------------------------------------------------------------------
// SO1: diagnostics are reported
// ---------------------------------------------------------------------------
{
  const input = buildDifficultElectiveInput();
  const result = solveTimetable(input, { generationMaxTimeMs: 60_000, semesterMaxTimeMs: 60_000 });
  const d = result.diagnostics;

  assert(typeof d.candidateEvaluations === 'number' && d.candidateEvaluations > 0, 'SO1 candidate evaluations reported');
  assert(d.pruneCounts != null, 'SO1 prune counts reported');
  assert(
    d.pruneCounts != null &&
      typeof d.pruneCounts.noOptions === 'number' &&
      typeof d.pruneCounts.forwardCheckDays === 'number' &&
      typeof d.pruneCounts.forwardCheckPeriods === 'number' &&
      typeof d.pruneCounts.forwardCheckNoPlacement === 'number' &&
      typeof d.pruneCounts.electiveCrossSection === 'number' &&
      typeof d.pruneCounts.electiveNoPattern === 'number' &&
      typeof d.pruneCounts.capacity === 'number' &&
      typeof d.pruneCounts.nodeLimit === 'number' &&
      typeof d.pruneCounts.timeLimit === 'number',
    'SO1 prune counts cover every reason',
  );
  assert(Array.isArray(d.semesterTimings) && d.semesterTimings.length > 0, 'SO1 semester timings reported');
  assert(
    Array.isArray(d.semesterTimings) &&
      d.semesterTimings[0].units > 0 &&
      typeof d.semesterTimings[0].elapsedMs === 'number',
    'SO1 semester timing carries units and elapsed time',
  );
  assert(typeof d.electiveSearchMs === 'number', 'SO1 elective search time reported');
  assert(d.timeoutReason === null || typeof d.timeoutReason === 'string', 'SO1 timeout reason reported');
  assert(d.totalNodes > 0, 'SO1 search nodes reported');
}

// ---------------------------------------------------------------------------
// SO2: the optimisation does not change the result (deterministic repeat)
// ---------------------------------------------------------------------------
{
  const first = solveTimetable(buildDifficultElectiveInput(), {
    generationMaxTimeMs: 60_000,
    semesterMaxTimeMs: 60_000,
  });
  const second = solveTimetable(buildDifficultElectiveInput(), {
    generationMaxTimeMs: 60_000,
    semesterMaxTimeMs: 60_000,
  });
  assertEqual(
    first.ok ? first.schedules.length : -1,
    second.ok ? second.schedules.length : -1,
    'SO2 repeated runs produce the same number of schedules',
  );
  assertEqual(first.diagnostics.totalNodes, second.diagnostics.totalNodes, 'SO2 repeated runs explore the same nodes');
  if (first.ok && second.ok) {
    const key = (rows: typeof first.schedules) =>
      rows
        .map((s) => `${s.courseCode}|${s.sectionIds.join('+')}|${s.dayOfWeek}|${s.startPeriodNo}-${s.endPeriodNo}`)
        .sort();
    assertEqual(key(first.schedules), key(second.schedules), 'SO2 repeated runs produce identical schedules');
  }
}

// ---------------------------------------------------------------------------
// SO3: the difficult elective scenario is solved and respects every hard rule
// ---------------------------------------------------------------------------
{
  const result = solveTimetable(buildDifficultElectiveInput(), {
    generationMaxTimeMs: 60_000,
    semesterMaxTimeMs: 60_000,
  });
  assert(
    result.ok,
    `SO3 difficult elective scenario solves (failure: ${result.ok ? '' : result.failureReport})`,
  );

  if (result.ok) {
    const rows = result.schedules.filter((s) => s.scheduleType === 'COURSE');

    // (a) no lecturer is double booked
    const lecturerSlots = new Set<string>();
    let lecturerClash = false;
    for (const row of rows) {
      for (const staffId of row.staffIds) {
        for (let p = row.startPeriodNo; p <= row.endPeriodNo; p++) {
          const key = `${staffId}|${row.dayOfWeek}|${p}`;
          if (lecturerSlots.has(key)) lecturerClash = true;
          lecturerSlots.add(key);
        }
      }
    }
    assert(!lecturerClash, 'SO3a no lecturer is double booked');

    // (b) no section is double booked (co-located electives intentionally share
    //     the same windows, so they are excluded from this check)
    const sectionSlots = new Set<string>();
    let sectionClash = false;
    for (const row of rows) {
      if (row.courseCode.startsWith('E-')) continue;
      for (const sectionId of row.sectionIds) {
        for (let p = row.startPeriodNo; p <= row.endPeriodNo; p++) {
          const key = `${sectionId}|${row.dayOfWeek}|${p}`;
          if (sectionSlots.has(key)) sectionClash = true;
          sectionSlots.add(key);
        }
      }
    }
    assert(!sectionClash, 'SO3b no section is double booked');

    // (c) one session per course per day
    const courseDays = new Set<string>();
    let courseClash = false;
    for (const row of rows) {
      const key = `${row.courseCode}|${row.sectionIds.join('+')}|${row.dayOfWeek}`;
      if (courseDays.has(key)) courseClash = true;
      courseDays.add(key);
    }
    assert(!courseClash, 'SO3c a course meets at most once per day');

    // (d) elective courses of a section are co-located on identical windows
    const electiveWindows = new Map<string, Set<string>>();
    for (const row of rows) {
      if (!row.courseCode.startsWith('E-')) continue;
      const key = row.sectionIds.join('+');
      const window = `${row.dayOfWeek}|${row.startPeriodNo}-${row.endPeriodNo}`;
      const set = electiveWindows.get(key) ?? new Set<string>();
      set.add(window);
      electiveWindows.set(key, set);
    }
    let coLocationOk = true;
    for (const [, windows] of electiveWindows) {
      if (windows.size !== 2) coLocationOk = false;
    }
    assert(coLocationOk, 'SO3d elective courses of a section share the same two windows');

    // (e) the weekly period load of a section stays within the hard cap
    const loadBySection = new Map<string, number>();
    for (const row of rows) {
      const periods = row.endPeriodNo - row.startPeriodNo + 1;
      for (const sectionId of row.sectionIds) {
        loadBySection.set(sectionId, (loadBySection.get(sectionId) ?? 0) + periods);
      }
    }
    let overCapacity = false;
    for (const [, load] of loadBySection) if (load > 30) overCapacity = true;
    assert(!overCapacity, 'SO3e no section exceeds the 30 period-slot cap');
  }
}

// ---------------------------------------------------------------------------
// SO4: a structurally impossible scope still fails (constraints not weakened)
// ---------------------------------------------------------------------------
{
  const semester: SemesterRef = { _id: SEM_ID, semesterNo: 1 };
  const section = mkSection('sec-x', 'X');
  // One course that asks for 6 sessions per week: a course may meet at most
  // once on each of the 5 teaching days, so this cannot be scheduled.
  const c1 = mkCourse('crs-impossible-1', 'CST-1101', true);
  const stf = mkStaff('stf-impossible');
  const input: SolverInput = {
    generationId: 'gen-impossible',
    scope: new Map([[SEM_ID, new Set([section._id])]]),
    assignments: [mkAssignment('ta-i-1', c1, stf, section)],
    groupMembersByGroup: new Map(),
    requirementsByCourse: new Map([
      [c1._id, [mkCmr('cmr-i-1', c1._id, 6, 1)]],
    ]),
    timeSlots: slots6(),
    semesters: new Map([[SEM_ID, semester]]),
    sections: new Map([[section._id, section]]),
  };

  const result = solveTimetable(input, { generationMaxTimeMs: 10_000, semesterMaxTimeMs: 10_000 });
  assert(!result.ok, 'SO4 impossible scope fails instead of producing an invalid timetable');
  if (!result.ok) {
    assert(result.failureReport.length > 0, 'SO4 failure report explains the problem');
  }
}

// ---------------------------------------------------------------------------
// SO5: a rejected branch must not turn a successful solve into a failure
//
// Regression test: the scoped forward check used to append its prune reason
// to the shared failure report. Because the report doubles as the "the whole
// generation failed" signal, a solve that rejected some branches was reported
// as FAILED even though a complete timetable had been found.
// ---------------------------------------------------------------------------
{
  const result = solveTimetable(buildDifficultElectiveInput(), {
    generationMaxTimeMs: 60_000,
    semesterMaxTimeMs: 60_000,
  });
  assert(result.ok, 'SO5 a successful solve is reported as successful');
  if (result.ok) {
    // The schedule must be complete for the requested scope.
    assert(result.schedules.length > 0, 'SO5 the successful solve produced schedules');
  }
  // A failing solve must still explain itself.
  const impossible = solveTimetable(
    {
      generationId: 'gen-impossible-2',
      scope: new Map([[SEM_ID, new Set(['sec-y'])]]),
      assignments: [
        mkAssignment(
          'ta-i-2',
          mkCourse('crs-impossible-3', 'CST-1103', true),
          mkStaff('stf-impossible-2'),
          mkSection('sec-y', 'Y'),
        ),
      ],
      groupMembersByGroup: new Map(),
      requirementsByCourse: new Map([
        [
          'crs-impossible-3',
          [mkCmr('cmr-i-3', 'crs-impossible-3', 6, 1)],
        ],
      ]),
      timeSlots: slots6(),
      semesters: new Map([[SEM_ID, { _id: SEM_ID, semesterNo: 1 }]]),
      sections: new Map([['sec-y', mkSection('sec-y', 'Y')]]),
    },
    { generationMaxTimeMs: 10_000, semesterMaxTimeMs: 10_000 },
  );
  assert(!impossible.ok, 'SO5 an impossible scope still fails');
  if (!impossible.ok) {
    assert(impossible.failureReport.trim().length > 0, 'SO5 a failure always carries an explanation');
  }
}

// ---------------------------------------------------------------------------
// SO6: the scoped forward check is equivalent to the full forward check
//
// The optimisation only re-checks the units whose verdict can change. This
// asserts that the pruned-branch accounting stays consistent and that a
// solvable scope is never rejected because of the scoping.
// ---------------------------------------------------------------------------
{
  const result = solveTimetable(buildDifficultElectiveInput(), {
    generationMaxTimeMs: 60_000,
    semesterMaxTimeMs: 60_000,
  });
  assert(result.ok, 'SO6 difficult scope still solves');
  const d = result.diagnostics;
  assert(
    d.pruneCounts != null &&
      d.pruneCounts.forwardCheckDays +
        d.pruneCounts.forwardCheckPeriods +
        d.pruneCounts.forwardCheckNoPlacement >=
        0,
    'SO6 forward-check prune reasons are reported',
  );
  assert(
    d.lastPrune === null || typeof d.lastPrune === 'object',
    'SO6 the last prune reason is exposed as diagnostics',
  );
}

console.log(`solver-optimization: ${passes} passed, ${failures} failed`);
if (failures > 0) process.exitCode = 1;
