import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getValidStartPeriods,
  isLunchCrossingAllowed,
  V2_MAX_LAB_BLOCKS_PER_ROOM_PER_DAY,
  V2_MAX_LAB_BLOCKS_PER_ROOM_PER_WEEK,
  V2_VALID_LAB_2P_START_PERIODS,
  V2_VALID_START_PERIODS,
  validateScheduleHardConstraints,
} from './constraints';
import { solveGlobalTimetableV2 } from './global-solver';
import { allocateV2Rooms, validateV2RoomAssignments } from './room-allocation';
import { solveTimetableV2 } from './solver';
import type {
  V2CourseMeetingRequirement,
  V2ElectiveBlock,
  V2GlobalSemesterInput,
  V2RoomRef,
  V2ScheduledSession,
  V2TeachingAssignment,
} from './types';
import { validateV2Timetable } from './validation';

const NOW = '2026-11-30T00:00:00.000Z';

const ROOMS: V2RoomRef[] = [
  { _id: 'r-t101', roomNumber: 'T101', roomType: 'THEATRE', building: 'NEW', capacity: 180, isActive: true },
  { _id: 'r-mb106', roomNumber: 'MB-106', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'r-mb107', roomNumber: 'MB-107', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'r-mb108', roomNumber: 'MB-108', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'r-mb109', roomNumber: 'MB-109', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'r-prac', roomNumber: 'Practical Lab', roomType: 'PRACTICAL_LAB', building: 'NEW', capacity: 50, isActive: true },
  { _id: 'r-c101', roomNumber: 'C101', roomType: 'CLASS', building: 'NEW', capacity: 60, isActive: true },
  { _id: 'r-c102', roomNumber: 'C102', roomType: 'CLASS', building: 'NEW', capacity: 60, isActive: true },
  { _id: 'r-c103', roomNumber: 'C103', roomType: 'CLASS', building: 'NEW', capacity: 60, isActive: true },
];

function mkSession(overrides: Partial<V2ScheduledSession>): V2ScheduledSession {
  return {
    _id: overrides._id ?? 's-1',
    generationVersion: 'V2',
    generationId: overrides.generationId ?? 'g-1',
    courseId: overrides.courseId ?? 'c-lab',
    courseCode: overrides.courseCode ?? 'CST-2112',
    courseName: overrides.courseName ?? 'Computer Lab Course',
    semesterId: overrides.semesterId ?? 'semester-3',
    semesterNo: overrides.semesterNo ?? 3,
    sectionIds: overrides.sectionIds ?? ['sec-A'],
    sectionNames: overrides.sectionNames ?? ['A'],
    combinedClassId: overrides.combinedClassId ?? null,
    combinedSectionsLabel: overrides.combinedSectionsLabel ?? null,
    electiveBlockId: overrides.electiveBlockId ?? null,
    electiveBlockName: overrides.electiveBlockName ?? null,
    staffIds: overrides.staffIds ?? ['st-1'],
    staffNames: overrides.staffNames ?? ['Dr. Alpha'],
    meetingType: overrides.meetingType ?? 'LAB',
    weeklySessionFrequency: overrides.weeklySessionFrequency ?? 1,
    totalWeeklyPeriods: overrides.totalWeeklyPeriods ?? 2,
    periodsPerSession: overrides.periodsPerSession ?? 2,
    selectedDistribution: overrides.selectedDistribution ?? '2',
    dayOfWeek: overrides.dayOfWeek ?? 1,
    startPeriodNo: overrides.startPeriodNo ?? 3,
    endPeriodNo: overrides.endPeriodNo ?? 4,
    roomId: overrides.roomId ?? 'r-mb106',
    roomNumber: overrides.roomNumber ?? 'MB-106',
    roomType: overrides.roomType ?? 'LAB',
    building: overrides.building ?? 'MAIN',
  };
}

function mkCmr(
  id: string,
  courseCode: string,
  semesterId: string,
  semesterNo: number,
  meetingType: V2CourseMeetingRequirement['meetingType'],
  totalWeeklyPeriods: number,
): V2CourseMeetingRequirement {
  return {
    _id: id,
    courseId: `course-${courseCode}`,
    courseCode,
    courseName: courseCode,
    semesterId,
    semesterNo,
    sectionId: null,
    sectionName: null,
    meetingType,
    totalWeeklyPeriods,
    resolvedDistribution:
      meetingType === 'LAB'
        ? [{ sessionsPerWeek: totalWeeklyPeriods / 2, periodsPerSession: 2 }]
        : totalWeeklyPeriods === 2
          ? [{ sessionsPerWeek: 1, periodsPerSession: 2 }]
          : [{ sessionsPerWeek: totalWeeklyPeriods, periodsPerSession: 1 }],
    distributionSource: 'AUTO',
    flexibleDistribution: meetingType !== 'LAB',
    combinedEligible: meetingType === 'LECTURE',
    roomTypeRequirement:
      meetingType === 'LAB'
        ? 'LAB'
        : meetingType === 'PRACTICAL'
          ? 'PRACTICAL_LAB'
          : meetingType === 'LISTENING'
            ? 'LANGUAGE_LAB'
            : 'CLASS',
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function mkTa(
  id: string,
  courseCode: string,
  semesterId: string,
  semesterNo: number,
  sec: string,
  staffId: string,
  staffName = staffId,
): V2TeachingAssignment {
  return {
    _id: id,
    courseId: `course-${courseCode}`,
    courseCode,
    semesterId,
    semesterNo,
    sectionId: `sec-${semesterNo}-${sec}`,
    sectionName: sec,
    staffIds: [staffId],
    staffNames: [staffName],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

test('P2.10-1: Approved valid-start-period definitions and capacity constants match university policy', () => {
  assert.deepEqual([...V2_VALID_LAB_2P_START_PERIODS], [1, 2, 3, 4, 5]);
  assert.deepEqual([...getValidStartPeriods('LAB', 2)], [1, 2, 3, 4, 5]);
  assert.deepEqual([...getValidStartPeriods('LECTURE', 2)], [1, 2, 4, 5]);
  assert.deepEqual([...getValidStartPeriods('PRACTICAL', 2)], [1, 2, 4, 5]);
  assert.deepEqual([...getValidStartPeriods('LISTENING', 2)], [1, 2, 4, 5]);
  assert.deepEqual([...V2_VALID_START_PERIODS[1]], [1, 2, 3, 4, 5, 6]);
  assert.equal(V2_MAX_LAB_BLOCKS_PER_ROOM_PER_DAY, 3);
  assert.equal(V2_MAX_LAB_BLOCKS_PER_ROOM_PER_WEEK, 15);
  assert.equal(4 * V2_MAX_LAB_BLOCKS_PER_ROOM_PER_WEEK, 60);
  assert.equal(isLunchCrossingAllowed('LAB', 3, 4), true);
  assert.equal(isLunchCrossingAllowed('LECTURE', 3, 4), false);
  assert.equal(isLunchCrossingAllowed('PRACTICAL', 3, 4), false);
});

test('P2.10-2: P3-P4 LAB placement succeeds, counts exactly 2 teaching periods (lunch excluded), while non-LAB P3-P4 is rejected', () => {
  const labCmr = mkCmr('cmr-1', 'CST-2112', 'semester-3', 3, 'LAB', 2);
  const labTa = mkTa('ta-1', 'CST-2112', 'semester-3', 3, 'A', 'st-1', 'Dr. Alpha');
  const labP3P4 = mkSession({
    courseId: labCmr.courseId,
    courseCode: 'CST-2112',
    sectionIds: [labTa.sectionId],
    sectionNames: ['A'],
    meetingType: 'LAB',
    dayOfWeek: 1,
    startPeriodNo: 3,
    endPeriodNo: 4,
    periodsPerSession: 2,
    totalWeeklyPeriods: 2,
  });

  const report = validateV2Timetable({
    cmrs: [labCmr],
    combinedClasses: [],
    teachingAssignments: [labTa],
    sessions: [labP3P4],
    rooms: ROOMS,
  });
  assert.equal(report.ok, true, JSON.stringify(report.issues));
  assert.equal(report.summary.totalPeriods, 2); // Lunch is NOT counted as a teaching period

  // Non-LAB LECTURE crossing P3-P4 MUST still be rejected
  const lecP3P4 = mkSession({
    _id: 's-lec',
    courseId: 'course-LEC',
    courseCode: 'CST-2101',
    meetingType: 'LECTURE',
    dayOfWeek: 2,
    startPeriodNo: 3,
    endPeriodNo: 4,
    roomId: 'r-c101',
    roomNumber: 'C101',
    roomType: 'CLASS',
  });
  const lecIssues = validateScheduleHardConstraints([lecP3P4], []);
  assert.ok(
    lecIssues.some((i) => i.code === 'LUNCH_BREAK_CROSSED'),
    'Non-LAB P3-P4 session must still fail LUNCH_BREAK_CROSSED',
  );
});

test('P2.10-3: P3-P4 LAB occupies BOTH P3 and P4 — room, lecturer, and section conflicts at P3 or P4 are rejected', () => {
  const labP3P4 = mkSession({
    _id: 's-lab',
    courseId: 'c-lab1',
    courseCode: 'CST-2112',
    sectionIds: ['sec-A'],
    staffIds: ['st-1'],
    dayOfWeek: 1,
    startPeriodNo: 3,
    endPeriodNo: 4,
    roomId: 'r-mb106',
    roomNumber: 'MB-106',
    roomType: 'LAB',
  });

  // Same room during P3 (P2-P3) -> ROOM_DOUBLE_BOOKING
  const roomClashP3 = mkSession({
    _id: 's-room-p3',
    courseId: 'c-lab2',
    courseCode: 'CST-2113',
    sectionIds: ['sec-B'],
    staffIds: ['st-2'],
    dayOfWeek: 1,
    startPeriodNo: 2,
    endPeriodNo: 3,
    roomId: 'r-mb106',
    roomNumber: 'MB-106',
    roomType: 'LAB',
  });
  assert.ok(
    validateV2RoomAssignments([labP3P4, roomClashP3]).some((i) => i.code === 'ROOM_DOUBLE_BOOKING'),
    'Room clash at P3 must be caught',
  );

  // Same room during P4 (P4-P5) -> ROOM_DOUBLE_BOOKING
  const roomClashP4 = mkSession({
    _id: 's-room-p4',
    courseId: 'c-lab3',
    courseCode: 'CST-2126',
    sectionIds: ['sec-C'],
    staffIds: ['st-3'],
    dayOfWeek: 1,
    startPeriodNo: 4,
    endPeriodNo: 5,
    roomId: 'r-mb106',
    roomNumber: 'MB-106',
    roomType: 'LAB',
  });
  assert.ok(
    validateV2RoomAssignments([labP3P4, roomClashP4]).some((i) => i.code === 'ROOM_DOUBLE_BOOKING'),
    'Room clash at P4 must be caught',
  );

  // Same lecturer during P3 or P4 -> LECTURER_CLASH
  const staffClashP4 = mkSession({
    _id: 's-staff-p4',
    courseId: 'c-lec1',
    courseCode: 'CST-2101',
    meetingType: 'LECTURE',
    sectionIds: ['sec-B'],
    staffIds: ['st-1'],
    dayOfWeek: 1,
    startPeriodNo: 4,
    endPeriodNo: 4,
    periodsPerSession: 1,
    roomId: 'r-c101',
    roomNumber: 'C101',
    roomType: 'CLASS',
  });
  assert.ok(
    validateScheduleHardConstraints([labP3P4, staffClashP4], []).some((i) => i.code === 'LECTURER_CLASH'),
    'Lecturer clash at P4 must be caught',
  );

  // Same section during P3 -> SECTION_CLASH
  const secClashP3 = mkSession({
    _id: 's-sec-p3',
    courseId: 'c-lec2',
    courseCode: 'CST-2102',
    meetingType: 'LECTURE',
    sectionIds: ['sec-A'],
    staffIds: ['st-9'],
    dayOfWeek: 1,
    startPeriodNo: 3,
    endPeriodNo: 3,
    periodsPerSession: 1,
    roomId: 'r-c102',
    roomNumber: 'C102',
    roomType: 'CLASS',
  });
  assert.ok(
    validateScheduleHardConstraints([labP3P4, secClashP3], []).some((i) => i.code === 'SECTION_CLASH'),
    'Section clash at P3 must be caught',
  );
});

test('P2.10-4: Single LAB room fits 3 blocks/day (P1-P2, P3-P4, P5-P6) = 15 blocks/week via real solver', () => {
  const oneLabOnly = ROOMS.filter((r) => r.roomType !== 'LAB' || r.roomNumber === 'MB-106');
  // 12 LAB blocks (3 courses × 2 sections × 4p = 12 blocks) > old 10-block limit, <= new 15-block limit in 1 room!
  const sem1: V2GlobalSemesterInput = {
    semesterId: 'semester-1',
    semesterNo: 1,
    cmrs: [
      mkCmr('c1', 'LAB-1', 'semester-1', 1, 'LAB', 4),
      mkCmr('c2', 'LAB-2', 'semester-1', 1, 'LAB', 4),
    ],
    combinedClasses: [],
    teachingAssignments: [
      mkTa('t1a', 'LAB-1', 'semester-1', 1, 'A', 'st-1'),
      mkTa('t1b', 'LAB-1', 'semester-1', 1, 'B', 'st-2'),
      mkTa('t2a', 'LAB-2', 'semester-1', 1, 'A', 'st-3'),
      mkTa('t2b', 'LAB-2', 'semester-1', 1, 'B', 'st-4'),
    ],
  };
  const sem3: V2GlobalSemesterInput = {
    semesterId: 'semester-3',
    semesterNo: 3,
    cmrs: [mkCmr('c3', 'LAB-3', 'semester-3', 3, 'LAB', 4)],
    combinedClasses: [],
    teachingAssignments: [
      mkTa('t3a', 'LAB-3', 'semester-3', 3, 'A', 'st-5'),
      mkTa('t3b', 'LAB-3', 'semester-3', 3, 'B', 'st-6'),
    ],
  };

  const res = solveGlobalTimetableV2({
    semesters: [sem1, sem3],
    officialRooms: oneLabOnly,
    sectionRooms: [],
    mode: 'OFFICIAL',
    includeResidualActivities: false,
    randomSeed: 202610,
  });
  assert.equal(res.ok, true, res.message);
  assert.equal(res.globalLecturerConflicts, 0);
  assert.equal(res.globalRoomConflicts, 0);
  const allLabs = res.semesters.flatMap((s) => s.academicSessions).filter((s) => s.meetingType === 'LAB');
  assert.equal(allLabs.length, 12);
  assert.ok(
    allLabs.some((s) => s.startPeriodNo === 3 && s.endPeriodNo === 4),
    '12 LAB blocks in 1 room must utilize at least one P3-P4 lunch-spanning LAB slot',
  );
});

test('P2.10-5: CST-1154 A+B/A+C parallel allowed & B+C rejected; Year 5 Elective Block not double-counted; Physics Practical uses PRACTICAL_LAB', () => {
  // CST-1154 parallel rules on P3-P4
  const cstA = mkSession({
    _id: 'cst-a',
    courseId: 'c-1154',
    courseCode: 'CST-1154',
    semesterId: 'semester-1',
    semesterNo: 1,
    sectionIds: ['sec-A'],
    sectionNames: ['A'],
    staffIds: ['st-nang'],
    staffNames: ['Dr. Nang Kham Soe'],
    dayOfWeek: 2,
    startPeriodNo: 3,
    endPeriodNo: 4,
    roomId: 'r-mb106',
    roomNumber: 'MB-106',
  });
  const cstB = mkSession({
    _id: 'cst-b',
    courseId: 'c-1154',
    courseCode: 'CST-1154',
    semesterId: 'semester-1',
    semesterNo: 1,
    sectionIds: ['sec-B'],
    sectionNames: ['B'],
    staffIds: ['st-nilar'],
    staffNames: ['Daw Nilar Soe'],
    dayOfWeek: 2,
    startPeriodNo: 3,
    endPeriodNo: 4,
    roomId: 'r-mb107',
    roomNumber: 'MB-107',
  });
  const cstC = mkSession({
    _id: 'cst-c',
    courseId: 'c-1154',
    courseCode: 'CST-1154',
    semesterId: 'semester-1',
    semesterNo: 1,
    sectionIds: ['sec-C'],
    sectionNames: ['C'],
    staffIds: ['st-nilar'],
    staffNames: ['Daw Nilar Soe'],
    dayOfWeek: 2,
    startPeriodNo: 3,
    endPeriodNo: 4,
    roomId: 'r-mb108',
    roomNumber: 'MB-108',
  });

  assert.equal(validateScheduleHardConstraints([cstA, cstB], []).length, 0, 'CST-1154 A+B parallel on P3-P4 must be valid');
  assert.equal(validateScheduleHardConstraints([cstA, cstC], []).length, 0, 'CST-1154 A+C parallel on P3-P4 must be valid');
  const bcIssues = validateScheduleHardConstraints([cstB, cstC], []);
  assert.ok(bcIssues.some((i) => i.code === 'CST1154_PARALLEL_LAB_FORBIDDEN'), 'CST-1154 B+C conflict must be rejected');

  // Year 5 Elective Block: 3 alternatives occupy 1 student slot (4p, not 12p) and 3 distinct LAB rooms
  const eb: V2ElectiveBlock = {
    _id: 'eb-y5',
    blockCode: 'Y5-ELECTIVE-WEB',
    name: 'Year 5 Web Elective',
    semesterId: 'semester-5',
    semesterNo: 5,
    sectionIds: ['sec-5-A'],
    sectionNames: ['A'],
    meetingType: 'LAB',
    requiredPeriods: 4,
    alternatives: [
      { courseId: 'course-CS-3117', courseCode: 'CS-3117', courseName: 'CS-3117' },
      { courseId: 'course-CS-3157A', courseCode: 'CS-3157A', courseName: 'CS-3157A' },
      { courseId: 'course-CS-3157B', courseCode: 'CS-3157B', courseName: 'CS-3157B' },
    ],
    status: 'active',
    createdAt: NOW,
    updatedAt: NOW,
  };
  const y5Res = solveTimetableV2({
    semesterId: 'semester-5',
    semesterNo: 5,
    cmrs: [
      mkCmr('c-3117', 'CS-3117', 'semester-5', 5, 'LAB', 4),
      mkCmr('c-3157a', 'CS-3157A', 'semester-5', 5, 'LAB', 4),
      mkCmr('c-3157b', 'CS-3157B', 'semester-5', 5, 'LAB', 4),
    ],
    combinedClasses: [],
    electiveBlocks: [eb],
    teachingAssignments: [
      mkTa('t-1', 'CS-3117', 'semester-5', 5, 'A', 'st-e1'),
      mkTa('t-2', 'CS-3157A', 'semester-5', 5, 'A', 'st-e2'),
      mkTa('t-3', 'CS-3157B', 'semester-5', 5, 'A', 'st-e3'),
    ],
    rooms: ROOMS,
    sectionRooms: [],
    randomSeed: 202610,
  });
  assert.equal(y5Res.ok, true, y5Res.ok ? '' : y5Res.message);
  const distinctSecSlots = new Set(y5Res.sessions.map((s) => `D${s.dayOfWeek}:P${s.startPeriodNo}-P${s.endPeriodNo}`));
  assert.equal(distinctSecSlots.size, 2, 'Elective Block must consume 2 student 2p slots (4p), not 6 (12p)');
  assert.equal(y5Res.sessions.length, 6, '3 alternatives × 2 blocks = 6 physical LAB room sessions');

  // Physics Practical must be allocated to PRACTICAL_LAB, never Computer Lab
  const physUnalloc = [
    {
      _id: 'phys-1',
      generationVersion: 'V2' as const,
      generationId: 'g-phys',
      courseId: 'course-P-1101',
      courseCode: 'P-1101',
      courseName: 'Physics Practical',
      semesterId: 'semester-1',
      semesterNo: 1,
      sectionIds: ['sec-1-A'],
      sectionNames: ['A'],
      combinedClassId: null,
      combinedSectionsLabel: null,
      electiveBlockId: null,
      electiveBlockName: null,
      staffIds: ['st-phys'],
      staffNames: ['Daw Physics'],
      meetingType: 'PRACTICAL' as const,
      weeklySessionFrequency: 1,
      totalWeeklyPeriods: 2,
      periodsPerSession: 2 as const,
      selectedDistribution: '2',
      dayOfWeek: 1,
      startPeriodNo: 1,
      endPeriodNo: 2,
    },
  ];
  const alloc = allocateV2Rooms(physUnalloc, ROOMS, []);
  assert.equal(alloc.ok, true);
  assert.equal(alloc.sessions[0].roomType, 'PRACTICAL_LAB');
  assert.notEqual(alloc.sessions[0].roomType, 'LAB');
});
