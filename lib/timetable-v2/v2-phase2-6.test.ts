import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateScheduleHardConstraints } from './constraints';
import { calculateResidualFreeCells, placeResidualActivities } from './residual-activities';
import { allocateV2Rooms } from './room-allocation';
import { solveTimetableV2 } from './solver';
import type {
  V2CourseMeetingRequirement,
  V2ElectiveBlock,
  V2RoomRef,
  V2ScheduledSession,
  V2TeachingAssignment,
} from './types';
import { validateV2Timetable } from './validation';

const ROOMS: V2RoomRef[] = [
  { _id: 'r-th1', roomNumber: 'T101', roomType: 'THEATRE', building: 'NEW', capacity: 120, isActive: true },
  { _id: 'r-th2', roomNumber: 'T102', roomType: 'THEATRE', building: 'NEW', capacity: 120, isActive: true },
  { _id: 'r-c1', roomNumber: 'MB-201', roomType: 'CLASS', building: 'MAIN', capacity: 60, isActive: true },
  { _id: 'r-c2', roomNumber: 'MB-202', roomType: 'CLASS', building: 'MAIN', capacity: 60, isActive: true },
  { _id: 'r-c3', roomNumber: 'MB-203', roomType: 'CLASS', building: 'MAIN', capacity: 60, isActive: true },
  { _id: 'r-l1', roomNumber: 'MB-106', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'r-l2', roomNumber: 'MB-107', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'r-l3', roomNumber: 'MB-108', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'r-l4', roomNumber: 'MB-109', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
];

function mkSession(overrides: Partial<V2ScheduledSession>): V2ScheduledSession {
  return {
    _id: 's-1',
    generationVersion: 'V2',
    generationId: 'g-1',
    courseId: 'c-1',
    courseCode: 'CS-101',
    courseName: 'Intro',
    semesterId: 'semester-1',
    semesterNo: 1,
    sectionIds: ['sec-A'],
    sectionNames: ['A'],
    combinedClassId: null,
    combinedSectionsLabel: null,
    staffIds: ['st-1'],
    staffNames: ['Lecturer X'],
    meetingType: 'LAB',
    weeklySessionFrequency: 1,
    totalWeeklyPeriods: 2,
    periodsPerSession: 2,
    dayOfWeek: 1,
    startPeriodNo: 1,
    endPeriodNo: 2,
    roomId: 'r-l1',
    roomNumber: 'MB-106',
    roomType: 'LAB',
    building: 'MAIN',
    ...overrides,
  };
}

// =========================================================================
// OBJECTIVE A: GLOBAL CROSS-SEMESTER RESOURCE CONFLICT TESTS (1..7)
// =========================================================================

test('P2.6-GLOBAL-1..3: Cross-semester lecturer clash REJECTED, room clash REJECTED, distinct lecturer + distinct room ALLOWED', () => {
  const sem1Session = mkSession({
    _id: 's-sem1',
    semesterId: 'semester-1',
    semesterNo: 1,
    staffIds: ['st-X'],
    staffNames: ['Lecturer X'],
    roomId: 'r-l1',
    roomNumber: 'MB-106',
    dayOfWeek: 1,
    startPeriodNo: 1,
    endPeriodNo: 2,
  });

  // TEST A: Same lecturer, same time, different semesters -> REJECTED
  const sem3SameLecturer = mkSession({
    _id: 's-sem3-lec',
    courseId: 'c-3',
    courseCode: 'CS-301',
    semesterId: 'semester-3',
    semesterNo: 3,
    staffIds: ['st-X'],
    staffNames: ['Lecturer X'],
    roomId: 'r-l2',
    roomNumber: 'MB-107',
    dayOfWeek: 1,
    startPeriodNo: 1,
    endPeriodNo: 2,
  });
  const errA = validateScheduleHardConstraints([sem3SameLecturer], [], [], [sem1Session]);
  assert.ok(errA.some((e) => e.code === 'GLOBAL_LECTURER_CLASH'), 'Expected GLOBAL_LECTURER_CLASH');

  // TEST B: Same physical room, same time, different semesters -> REJECTED
  const sem3SameRoom = mkSession({
    _id: 's-sem3-room',
    courseId: 'c-3',
    courseCode: 'CS-301',
    semesterId: 'semester-3',
    semesterNo: 3,
    staffIds: ['st-Y'],
    staffNames: ['Lecturer Y'],
    roomId: 'r-l1',
    roomNumber: 'MB-106',
    dayOfWeek: 1,
    startPeriodNo: 1,
    endPeriodNo: 2,
  });
  const errB = validateScheduleHardConstraints([sem3SameRoom], [], [], [sem1Session]);
  assert.ok(errB.some((e) => e.code === 'GLOBAL_ROOM_CLASH'), 'Expected GLOBAL_ROOM_CLASH');

  // TEST C: Different lecturers + different physical rooms at same time across semesters -> ALLOWED
  const sem3Distinct = mkSession({
    _id: 's-sem3-ok',
    courseId: 'c-3',
    courseCode: 'CS-301',
    semesterId: 'semester-3',
    semesterNo: 3,
    staffIds: ['st-Y'],
    staffNames: ['Lecturer Y'],
    roomId: 'r-l2',
    roomNumber: 'MB-107',
    dayOfWeek: 1,
    startPeriodNo: 1,
    endPeriodNo: 2,
  });
  const errC = validateScheduleHardConstraints([sem3Distinct], [], [], [sem1Session]);
  assert.equal(errC.length, 0, `Expected 0 issues, got: ${errC.map((e) => e.message).join('; ')}`);

  // Room allocator also avoids external occupied room r-l1 and assigns r-l2
  const alloc = allocateV2Rooms(
    [
      {
        _id: 'u-1',
        generationVersion: 'V2',
        generationId: 'g-3',
        courseId: 'c-3',
        courseCode: 'CS-301',
        courseName: 'CS-301',
        semesterId: 'semester-3',
        semesterNo: 3,
        sectionIds: ['sec-A'],
        sectionNames: ['A'],
        combinedClassId: null,
        combinedSectionsLabel: null,
        staffIds: ['st-Y'],
        staffNames: ['Lecturer Y'],
        meetingType: 'LAB',
        weeklySessionFrequency: 1,
        totalWeeklyPeriods: 2,
        periodsPerSession: 2,
        dayOfWeek: 1,
        startPeriodNo: 1,
        endPeriodNo: 2,
      },
    ],
    ROOMS,
    [],
    [sem1Session],
  );
  assert.equal(alloc.ok, true);
  assert.notEqual(alloc.sessions[0].roomId, 'r-l1', 'Allocator must NOT reuse externally occupied MB-106');
});

test('P2.6-GLOBAL-SOLVER: Solver avoids external cross-semester lecturer slots automatically', () => {
  // Block Lecturer X on Day 1 P1-P6, Day 2 P1-P6, Day 3 P1-P6, Day 4 P1-P6 in Semester 1
  const external: V2ScheduledSession[] = [1, 2, 3, 4].map((d) =>
    mkSession({
      _id: `ext-d${d}`,
      semesterId: 'semester-1',
      semesterNo: 1,
      staffIds: ['st-X'],
      staffNames: ['Lecturer X'],
      roomId: 'r-c1',
      roomNumber: 'MB-201',
      roomType: 'CLASS',
      meetingType: 'LECTURE',
      dayOfWeek: d,
      startPeriodNo: 1,
      endPeriodNo: 6,
      periodsPerSession: 2,
    }),
  );
  const cmr: V2CourseMeetingRequirement = {
    _id: 'cmr-3',
    courseId: 'c-3',
    courseCode: 'CS-301',
    courseName: 'CS-301',
    semesterId: 'semester-3',
    semesterNo: 3,
    sectionId: null,
    sectionName: null,
    meetingType: 'LAB',
    totalWeeklyPeriods: 2,
    resolvedDistribution: [{ sessionsPerWeek: 1, periodsPerSession: 2 }],
    distributionSource: 'AUTO',
    flexibleDistribution: false,
    combinedEligible: false,
    roomTypeRequirement: 'LAB',
    createdAt: '',
    updatedAt: '',
  };
  const ta: V2TeachingAssignment = {
    _id: 'ta-3',
    courseId: 'c-3',
    courseCode: 'CS-301',
    semesterId: 'semester-3',
    semesterNo: 3,
    sectionId: 'sec-A',
    sectionName: 'A',
    staffIds: ['st-X'],
    staffNames: ['Lecturer X'],
    createdAt: '',
    updatedAt: '',
  };

  const solved = solveTimetableV2({
    semesterId: 'semester-3',
    semesterNo: 3,
    cmrs: [cmr],
    combinedClasses: [],
    teachingAssignments: [ta],
    rooms: ROOMS,
    sectionRooms: [],
    externalSessions: external,
    randomSeed: 777,
  });
  assert.equal(solved.ok, true, solved.ok ? '' : solved.message);
  assert.equal(solved.sessions[0].dayOfWeek, 5, 'Solver must place Lecturer X on Day 5 (the only free day)');
  assert.equal(solved.validationReport.ok, true);
});

// =========================================================================
// OBJECTIVE B: RESIDUAL LMS & ASSIGNMENT PLACEMENT TESTS (8..20)
// =========================================================================

test('P2.6-RESIDUAL-8..17: Two-stage residual LMS/Assignment uses only free cells, never overwrites courses, is deterministic, and reports shortages without invalidating academic schedule', () => {
  const cmrs: V2CourseMeetingRequirement[] = [
    {
      _id: 'cmr-c1',
      courseId: 'c-1',
      courseCode: 'CS-101',
      courseName: 'CS-101',
      semesterId: 'semester-1',
      semesterNo: 1,
      sectionId: null,
      sectionName: null,
      meetingType: 'LECTURE',
      totalWeeklyPeriods: 4,
      resolvedDistribution: [{ sessionsPerWeek: 2, periodsPerSession: 2 }],
      distributionSource: 'AUTO',
      flexibleDistribution: true,
      combinedEligible: false,
      roomTypeRequirement: 'CLASS',
      createdAt: '',
      updatedAt: '',
    },
  ];
  const tas: V2TeachingAssignment[] = ['A', 'B'].map((sec) => ({
    _id: `ta-${sec}`,
    courseId: 'c-1',
    courseCode: 'CS-101',
    semesterId: 'semester-1',
    semesterNo: 1,
    sectionId: `sec-${sec}`,
    sectionName: sec,
    staffIds: [`st-${sec}`],
    staffNames: [`Staff ${sec}`],
    createdAt: '',
    updatedAt: '',
  }));

  // 1. Default balanced residual placement (4 academic + 26 free -> 13 LMS + 13 Assignment per section)
  const run1 = solveTimetableV2({
    semesterId: 'semester-1',
    semesterNo: 1,
    cmrs,
    combinedClasses: [],
    teachingAssignments: tas,
    rooms: ROOMS,
    sectionRooms: [],
    includeResidualActivities: true,
    randomSeed: 202626,
  });
  const run2 = solveTimetableV2({
    semesterId: 'semester-1',
    semesterNo: 1,
    cmrs,
    combinedClasses: [],
    teachingAssignments: tas,
    rooms: ROOMS,
    sectionRooms: [],
    includeResidualActivities: true,
    randomSeed: 202626,
  });

  assert.equal(run1.ok, true);
  assert.equal(run2.ok, true);
  if (!run1.ok || !run2.ok) return;
  assert.equal(run1.validationReport.ok, true, run1.validationReport.issues.map((i) => i.message).join('; '));
  assert.ok(run1.residualPlacement?.ok);
  assert.equal(run1.residualPlacement?.sectionSummaries.length, 2);
  for (const sum of run1.residualPlacement!.sectionSummaries) {
    assert.equal(sum.academicOccupiedPeriods, 4);
    assert.equal(sum.freeCellsBeforeResidual, 26);
    assert.equal(sum.placedLmsPeriods, 13);
    assert.equal(sum.placedAssignmentPeriods, 13);
    assert.equal(sum.remainingFreeCells, 0);
  }
  // Determinism: identical seed -> identical residual slots
  const sig = (arr: V2ScheduledSession[]) =>
    arr.map((s) => `${s.sectionNames.join('+')}:${s.activityKind}:D${s.dayOfWeek}P${s.startPeriodNo}`).sort().join('|');
  assert.equal(sig(run1.residualSessions ?? []), sig(run2.residualSessions ?? []));

  // 2. Explicit shortage diagnostic preserves valid academic schedule without overwriting any course!
  const shortageRun = solveTimetableV2({
    semesterId: 'semester-1',
    semesterNo: 1,
    cmrs,
    combinedClasses: [],
    teachingAssignments: tas,
    rooms: ROOMS,
    sectionRooms: [],
    includeResidualActivities: true,
    residualRequirements: [{ lmsPeriods: 20, assignmentPeriods: 15 }], // 35 > 26 free cells!
    randomSeed: 202626,
  });
  assert.equal(shortageRun.ok, true, 'Academic schedule MUST remain valid despite residual shortage');
  if (!shortageRun.ok) return;
  assert.equal(shortageRun.validationReport.ok, true);
  assert.equal(shortageRun.residualPlacement?.ok, false);
  assert.equal(shortageRun.residualPlacement?.shortages.length, 2);
  assert.equal(shortageRun.residualPlacement?.shortages[0].shortage, 9); // 35 - 26 = 9
  // Academic sessions completely untouched
  assert.equal(shortageRun.academicSessions?.length, run1.academicSessions?.length);
});

test('P2.6-RESIDUAL-ELECTIVE: Year 5 Elective Block counts once per slot (no triple-counting of occupied cells)', () => {
  const eb: V2ElectiveBlock = {
    _id: 'eb-1',
    blockCode: 'Y5-WEB',
    name: 'Y5 Web',
    semesterId: 'semester-5',
    semesterNo: 5,
    year: 5,
    meetingType: 'LAB',
    requiredPeriods: 4,
    sectionIds: ['sec-A'],
    sectionNames: ['A'],
    alternatives: [
      { courseId: 'c-j2ee', courseCode: 'CS-3117', courseName: 'J2EE' },
      { courseId: 'c-php', courseCode: 'CS-3157A', courseName: 'PHP' },
      { courseId: 'c-cs', courseCode: 'CS-3157B', courseName: 'C#' },
    ],
    status: 'active',
    createdAt: '',
    updatedAt: '',
  };
  // 3 alternatives at exact same D1:P1-P2 and D2:P1-P2 -> only 4 occupied periods (26 free, NOT 18!)
  const academic: V2ScheduledSession[] = eb.alternatives.flatMap((alt, idx) => [
    mkSession({ _id: `e1-${idx}`, courseId: alt.courseId, courseCode: alt.courseCode, semesterId: 'semester-5', semesterNo: 5, electiveBlockId: eb._id, dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2, roomId: `r-l${idx + 1}`, roomNumber: `MB-10${idx + 6}`, staffIds: [`st-${idx}`] }),
    mkSession({ _id: `e2-${idx}`, courseId: alt.courseId, courseCode: alt.courseCode, semesterId: 'semester-5', semesterNo: 5, electiveBlockId: eb._id, dayOfWeek: 2, startPeriodNo: 1, endPeriodNo: 2, roomId: `r-l${idx + 1}`, roomNumber: `MB-10${idx + 6}`, staffIds: [`st-${idx}`] }),
  ]);

  const free = calculateResidualFreeCells(academic, 'semester-5');
  assert.equal(free.length, 1);
  assert.equal(free[0].academicOccupiedPeriods, 4);
  assert.equal(free[0].freeCells.length, 26);

  const placed = placeResidualActivities({
    generationId: 'g-eb',
    semesterId: 'semester-5',
    semesterNo: 5,
    academicSessions: academic,
  });
  assert.equal(placed.ok, true);
  assert.equal(placed.sectionSummaries[0].placedLmsPeriods, 13);
  assert.equal(placed.sectionSummaries[0].placedAssignmentPeriods, 13);

  const val = validateV2Timetable({
    cmrs: [],
    combinedClasses: [],
    electiveBlocks: [eb],
    teachingAssignments: [],
    sessions: placed.finalSessions,
    rooms: ROOMS,
  });
  assert.equal(val.ok, true, val.issues.map((i) => i.message).join('; '));
});
