import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  defaultRoomTypeForMeetingType,
  resolveCmrDistribution,
} from './cmr-distribution.ts';
import { validateCombinedClassInput } from './combined-class.ts';
import { validateScheduleHardConstraints } from './constraints.ts';
import { checkV2Novelty, computeV2StructuralIdentity } from './novelty-gate.ts';
import { validateV2RoomAssignments } from './room-allocation.ts';
import { solveTimetableV2 } from './solver.ts';
import {
  V2_COL,
  type V2CombinedClass,
  type V2CourseMeetingRequirement,
  type V2RoomRef,
  type V2ScheduledSession,
  type V2SectionRoomRef,
  type V2TeachingAssignment,
} from './types.ts';

const NOW = '2026-11-28T00:00:00.000Z';

const TEST_ROOMS: V2RoomRef[] = [
  { _id: 'r-c1', roomNumber: 'MB-201', roomType: 'CLASS', building: 'MAIN', capacity: 60, isActive: true },
  { _id: 'r-c2', roomNumber: 'MB-202', roomType: 'CLASS', building: 'MAIN', capacity: 60, isActive: true },
  { _id: 'r-c3', roomNumber: 'MB-203', roomType: 'CLASS', building: 'MAIN', capacity: 60, isActive: true },
  { _id: 'r-t1', roomNumber: 'T101', roomType: 'THEATRE', building: 'NEW', capacity: 120, isActive: true },
  { _id: 'r-t2', roomNumber: 'T102', roomType: 'THEATRE', building: 'NEW', capacity: 120, isActive: true },
  { _id: 'r-l1', roomNumber: 'MB-106', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'r-l2', roomNumber: 'MB-107', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'r-l3', roomNumber: 'MB-108', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'r-l4', roomNumber: 'MB-109', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'r-prac', roomNumber: 'Practical Lab', roomType: 'PRACTICAL_LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'r-lang', roomNumber: 'Language Lab', roomType: 'LANGUAGE_LAB', building: 'MAIN', capacity: 50, isActive: true },
];

const TEST_SECTION_ROOMS: V2SectionRoomRef[] = [
  { semesterId: 'sem-5', sectionId: 'sec-A', roomId: 'r-c1' },
  { semesterId: 'sem-5', sectionId: 'sec-B', roomId: 'r-c2' },
  { semesterId: 'sem-5', sectionId: 'sec-C', roomId: 'r-c3' },
];

function makeCmr(
  courseId: string,
  courseCode: string,
  meetingType: 'LECTURE' | 'LAB' | 'PRACTICAL' | 'LISTENING',
  totalWeeklyPeriods: number,
  opts?: { freq?: number | null; pps?: number | null; combinedEligible?: boolean },
): V2CourseMeetingRequirement {
  const dist = resolveCmrDistribution({
    courseCode,
    meetingType,
    totalWeeklyPeriods,
    weeklySessionFrequency: opts?.freq ?? null,
    periodsPerSession: opts?.pps ?? null,
  });
  assert.equal(dist.ok, true);
  return {
    _id: `cmr-${courseId}-${meetingType}`,
    courseId,
    courseCode,
    courseName: courseCode,
    semesterId: 'sem-5',
    semesterNo: 5,
    sectionId: null,
    sectionName: null,
    meetingType,
    totalWeeklyPeriods,
    weeklySessionFrequency: dist.effectiveSessionsPerWeek,
    periodsPerSession: opts?.pps ?? null,
    resolvedDistribution: dist.distribution,
    distributionSource: dist.distributionSource,
    combinedEligible: meetingType === 'LECTURE' ? Boolean(opts?.combinedEligible) : false,
    roomTypeRequirement: defaultRoomTypeForMeetingType(meetingType),
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function makeTA(
  courseId: string,
  courseCode: string,
  sectionId: string,
  sectionName: string,
  staffIds: string[],
  staffNames: string[],
): V2TeachingAssignment {
  return {
    _id: `ta-${courseId}-${sectionId}`,
    courseId,
    courseCode,
    courseName: courseCode,
    semesterId: 'sem-5',
    semesterNo: 5,
    sectionId,
    sectionName,
    staffIds,
    staffNames,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

test('TEST A: Combined Lecture A+B+C is allowed and allocated to a Theatre', () => {
  const cmr = makeCmr('c-3112', 'CST-3112', 'LECTURE', 4, { pps: 2, combinedEligible: true });
  const cc: V2CombinedClass = {
    _id: 'cc-1',
    courseId: 'c-3112',
    courseCode: 'CST-3112',
    semesterId: 'sem-5',
    semesterNo: 5,
    meetingType: 'LECTURE',
    sectionIds: ['sec-A', 'sec-B', 'sec-C'],
    sectionNames: ['A', 'B', 'C'],
    staffIds: ['st-1'],
    staffNames: ['Lecturer A'],
    groupName: 'CST-3112 (A+B+C)',
    createdAt: NOW,
    updatedAt: NOW,
  };
  const res = solveTimetableV2({
    semesterId: 'sem-5',
    semesterNo: 5,
    cmrs: [cmr],
    combinedClasses: [cc],
    teachingAssignments: [],
    rooms: TEST_ROOMS,
    sectionRooms: TEST_SECTION_ROOMS,
    randomSeed: 101,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.sessions.length, 2);
  for (const s of res.sessions) {
    assert.deepEqual(s.sectionNames, ['A', 'B', 'C']);
    assert.equal(s.roomType, 'THEATRE');
  }
});

test('TEST B: Same course, same semester, same period, different sections (not combined) is REJECTED', () => {
  const sA: V2ScheduledSession = {
    _id: 's1',
    generationVersion: 'V2',
    generationId: 'g1',
    courseId: 'c-1',
    courseCode: 'CS-101',
    courseName: 'Course A',
    semesterId: 'sem-1',
    semesterNo: 1,
    sectionIds: ['sec-A'],
    sectionNames: ['A'],
    combinedClassId: null,
    combinedSectionsLabel: null,
    staffIds: ['st-1'],
    staffNames: ['L1'],
    meetingType: 'LECTURE',
    weeklySessionFrequency: 2,
    totalWeeklyPeriods: 2,
    periodsPerSession: 1,
    dayOfWeek: 1,
    startPeriodNo: 1,
    endPeriodNo: 1,
    roomId: 'r-c1',
    roomNumber: 'MB-201',
    roomType: 'CLASS',
    building: 'MAIN',
  };
  const sB: V2ScheduledSession = {
    ...sA,
    _id: 's2',
    sectionIds: ['sec-B'],
    sectionNames: ['B'],
    staffIds: ['st-2'],
    staffNames: ['L2'],
    roomId: 'r-c2',
    roomNumber: 'MB-202',
  };
  const issues = validateScheduleHardConstraints([sA, sB], []);
  assert.ok(issues.some((i) => i.code === 'SAME_COURSE_SEMESTER_PERIOD_CLASH'));
});

test('TEST C: Same course, same semester, same period for valid Combined Lecture is ALLOWED', () => {
  const cc: V2CombinedClass = {
    _id: 'cc-valid',
    courseId: 'c-1',
    courseCode: 'CS-101',
    semesterId: 'sem-1',
    semesterNo: 1,
    meetingType: 'LECTURE',
    sectionIds: ['sec-A', 'sec-B'],
    sectionNames: ['A', 'B'],
    staffIds: ['st-1'],
    staffNames: ['L1'],
    groupName: 'CS-101 (A+B)',
    createdAt: NOW,
    updatedAt: NOW,
  };
  const sCombined: V2ScheduledSession = {
    _id: 's1',
    generationVersion: 'V2',
    generationId: 'g1',
    courseId: 'c-1',
    courseCode: 'CS-101',
    courseName: 'Course A',
    semesterId: 'sem-1',
    semesterNo: 1,
    sectionIds: ['sec-A', 'sec-B'],
    sectionNames: ['A', 'B'],
    combinedClassId: 'cc-valid',
    combinedSectionsLabel: 'A+B',
    staffIds: ['st-1'],
    staffNames: ['L1'],
    meetingType: 'LECTURE',
    weeklySessionFrequency: 2,
    totalWeeklyPeriods: 2,
    periodsPerSession: 1,
    dayOfWeek: 1,
    startPeriodNo: 1,
    endPeriodNo: 1,
    roomId: 'r-t1',
    roomNumber: 'T101',
    roomType: 'THEATRE',
    building: 'NEW',
  };
  const issues = validateScheduleHardConstraints([sCombined], [cc]);
  assert.equal(issues.length, 0);
});

test('TEST D, E, F: Combined LAB, Combined PRACTICAL, Combined LISTENING are REJECTED', () => {
  for (const mt of ['LAB', 'PRACTICAL', 'LISTENING'] as const) {
    const issues = validateCombinedClassInput({
      courseId: 'c-1',
      courseCode: 'CS-101',
      semesterId: 'sem-5',
      semesterNo: 5,
      meetingType: mt,
      sectionIds: ['sec-A', 'sec-B'],
      staffIds: ['st-1'],
      rooms: TEST_ROOMS,
    });
    assert.ok(
      issues.some((i) => i.code === 'COMBINED_NON_LECTURE_FORBIDDEN'),
      `Expected COMBINED_NON_LECTURE_FORBIDDEN for ${mt}`,
    );
  }
});

test('TEST G: Multiple assigned lecturers preserve 4 weekly periods ONCE (no co-teaching, no 2+2 split, no duplication)', () => {
  const cmr = makeCmr('c-3112', 'CST-3112', 'LECTURE', 4, { pps: 2, combinedEligible: true });
  const cc: V2CombinedClass = {
    _id: 'cc-multi',
    courseId: 'c-3112',
    courseCode: 'CST-3112',
    semesterId: 'sem-5',
    semesterNo: 5,
    meetingType: 'LECTURE',
    sectionIds: ['sec-A', 'sec-B', 'sec-C'],
    sectionNames: ['A', 'B', 'C'],
    staffIds: ['st-A', 'st-B'],
    staffNames: ['Lecturer A', 'Lecturer B'],
    groupName: 'CST-3112 (A+B+C)',
    createdAt: NOW,
    updatedAt: NOW,
  };
  const res = solveTimetableV2({
    semesterId: 'sem-5',
    semesterNo: 5,
    cmrs: [cmr],
    combinedClasses: [cc],
    teachingAssignments: [],
    rooms: TEST_ROOMS,
    sectionRooms: TEST_SECTION_ROOMS,
    randomSeed: 202,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const totalScheduledPeriods = res.sessions.reduce(
    (sum, s) => sum + (s.endPeriodNo - s.startPeriodNo + 1),
    0,
  );
  assert.equal(totalScheduledPeriods, 4);
  assert.equal(res.sessions.length, 2);
  for (const s of res.sessions) {
    assert.deepEqual(s.staffIds, ['st-A', 'st-B']);
    assert.deepEqual(s.staffNames, ['Lecturer A', 'Lecturer B']);
  }
});

test('TEST H: Lecturer conflict is prevented across simultaneous sessions', () => {
  const s1: V2ScheduledSession = {
    _id: 's1',
    generationVersion: 'V2',
    generationId: 'g1',
    courseId: 'c-1',
    courseCode: 'CS-101',
    courseName: 'CS-101',
    semesterId: 'sem-5',
    semesterNo: 5,
    sectionIds: ['sec-A'],
    sectionNames: ['A'],
    combinedClassId: null,
    combinedSectionsLabel: null,
    staffIds: ['st-1'],
    staffNames: ['L1'],
    meetingType: 'LECTURE',
    weeklySessionFrequency: 2,
    totalWeeklyPeriods: 2,
    periodsPerSession: 1,
    dayOfWeek: 2,
    startPeriodNo: 2,
    endPeriodNo: 2,
    roomId: 'r-c1',
    roomNumber: 'MB-201',
    roomType: 'CLASS',
    building: 'MAIN',
  };
  const s2: V2ScheduledSession = {
    ...s1,
    _id: 's2',
    courseId: 'c-2',
    courseCode: 'CS-102',
    sectionIds: ['sec-B'],
    sectionNames: ['B'],
    roomId: 'r-c2',
    roomNumber: 'MB-202',
  };
  const issues = validateScheduleHardConstraints([s1, s2], []);
  assert.ok(issues.some((i) => i.code === 'LECTURER_CLASH'));
});

test('TEST I: CMR automatic distribution for 4p Lecture+Lab preserves exact weekly totals (LAB uses 2 consecutive periods)', () => {
  const lec = resolveCmrDistribution({ meetingType: 'LECTURE', totalWeeklyPeriods: 2 });
  const lab = resolveCmrDistribution({ meetingType: 'LAB', totalWeeklyPeriods: 2 });
  assert.equal(lec.ok, true);
  assert.equal(lab.ok, true);
  if (!lec.ok || !lab.ok) return;
  assert.equal(lec.distribution.reduce((s, x) => s + x.sessionsPerWeek * x.periodsPerSession, 0), 2);
  assert.deepEqual(lab.distribution, [{ sessionsPerWeek: 1, periodsPerSession: 2 }]);
});

test('TEST J: Two-period Computer Lab (C++, Java, PHP, Database Lab) auto-distributes to 2x2p and uses MB-106..MB-109', () => {
  const cmr = makeCmr('c-cpp', 'CST-2111', 'LAB', 4);
  assert.deepEqual(cmr.resolvedDistribution, [{ sessionsPerWeek: 2, periodsPerSession: 2 }]);
  const ta = makeTA('c-cpp', 'CST-2111', 'sec-A', 'A', ['st-1'], ['Lecturer A']);
  const res = solveTimetableV2({
    semesterId: 'sem-5',
    semesterNo: 5,
    cmrs: [cmr],
    combinedClasses: [],
    teachingAssignments: [ta],
    rooms: TEST_ROOMS,
    sectionRooms: TEST_SECTION_ROOMS,
    randomSeed: 303,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.sessions.length, 2);
  for (const s of res.sessions) {
    assert.equal(s.endPeriodNo - s.startPeriodNo + 1, 2);
    assert.equal(s.roomType, 'LAB');
    assert.match(s.roomNumber, /^MB-10[6-9]$/);
  }
});

test('TEST K: Practical Lab (Physics Practical 2p) uses Practical Lab room', () => {
  const cmr = makeCmr('c-phys', 'P-1101', 'PRACTICAL', 2);
  assert.deepEqual(cmr.resolvedDistribution, [{ sessionsPerWeek: 2, periodsPerSession: 1 }]);
  const ta = makeTA('c-phys', 'P-1101', 'sec-A', 'A', ['st-2'], ['Lecturer B']);
  const res = solveTimetableV2({
    semesterId: 'sem-5',
    semesterNo: 5,
    cmrs: [cmr],
    combinedClasses: [],
    teachingAssignments: [ta],
    rooms: TEST_ROOMS,
    sectionRooms: TEST_SECTION_ROOMS,
    randomSeed: 404,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.sessions.length, 2);
  for (const s of res.sessions) {
    assert.equal(s.roomType, 'PRACTICAL_LAB');
    assert.equal(s.roomNumber, 'Practical Lab');
  }
});

test('TEST L: English Listening (2p) uses Language Lab room', () => {
  const cmr = makeCmr('c-eng', 'E-1101', 'LISTENING', 2);
  assert.deepEqual(cmr.resolvedDistribution, [{ sessionsPerWeek: 2, periodsPerSession: 1 }]);
  const ta = makeTA('c-eng', 'E-1101', 'sec-A', 'A', ['st-3'], ['Lecturer C']);
  const res = solveTimetableV2({
    semesterId: 'sem-5',
    semesterNo: 5,
    cmrs: [cmr],
    combinedClasses: [],
    teachingAssignments: [ta],
    rooms: TEST_ROOMS,
    sectionRooms: TEST_SECTION_ROOMS,
    randomSeed: 505,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.sessions.length, 2);
  for (const s of res.sessions) {
    assert.equal(s.roomType, 'LANGUAGE_LAB');
    assert.equal(s.roomNumber, 'Language Lab');
  }
});

test('TEST M: Room collision is detected and rejected', () => {
  const s1: V2ScheduledSession = {
    _id: 's1',
    generationVersion: 'V2',
    generationId: 'g1',
    courseId: 'c-1',
    courseCode: 'CS-1',
    courseName: 'CS-1',
    semesterId: 'sem-5',
    semesterNo: 5,
    sectionIds: ['sec-A'],
    sectionNames: ['A'],
    combinedClassId: null,
    combinedSectionsLabel: null,
    staffIds: ['st-1'],
    staffNames: ['L1'],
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
  };
  const s2: V2ScheduledSession = {
    ...s1,
    _id: 's2',
    courseId: 'c-2',
    courseCode: 'CS-2',
    sectionIds: ['sec-B'],
    sectionNames: ['B'],
    staffIds: ['st-2'],
  };
  const issues = validateV2RoomAssignments([s1, s2]);
  assert.ok(issues.some((i) => i.code === 'ROOM_DOUBLE_BOOKING'));
});

test('TEST N: Combined Lecture + separate Lab cannot overlap for participating sections', () => {
  const cmrLec = makeCmr('c-3112', 'CST-3112', 'LECTURE', 2, { pps: 2, combinedEligible: true });
  const cmrLab = makeCmr('c-3112', 'CST-3112', 'LAB', 2, { pps: 2 });
  const cc: V2CombinedClass = {
    _id: 'cc-n',
    courseId: 'c-3112',
    courseCode: 'CST-3112',
    semesterId: 'sem-5',
    semesterNo: 5,
    meetingType: 'LECTURE',
    sectionIds: ['sec-A', 'sec-B'],
    sectionNames: ['A', 'B'],
    staffIds: ['st-1'],
    staffNames: ['Lecturer A'],
    groupName: 'CST-3112 (A+B)',
    createdAt: NOW,
    updatedAt: NOW,
  };
  const res = solveTimetableV2({
    semesterId: 'sem-5',
    semesterNo: 5,
    cmrs: [cmrLec, cmrLab],
    combinedClasses: [cc],
    teachingAssignments: [
      makeTA('c-3112', 'CST-3112', 'sec-A', 'A', ['st-1'], ['Lecturer A']),
      makeTA('c-3112', 'CST-3112', 'sec-B', 'B', ['st-2'], ['Lecturer B']),
    ],
    rooms: TEST_ROOMS,
    sectionRooms: TEST_SECTION_ROOMS,
    randomSeed: 606,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  // 1 combined lecture + 2 separate labs (A and B) = 3 sessions, zero clashes
  assert.equal(res.sessions.length, 3);
  assert.equal(res.validationReport.ok, true);
  const labSessions = res.sessions.filter((s) => s.meetingType === 'LAB');
  assert.equal(labSessions.length, 2);
  for (const lab of labSessions) {
    assert.equal(lab.sectionIds.length, 1);
    assert.equal(lab.combinedClassId, null);
  }
});

test('TEST O: V1 critical files remain 100% unmodified', () => {
  const expected: Record<string, string> = {
    'app/admin/timetable-generation/page.tsx': 'c05cadc2034569c746eb9eac32ff325b6e67ff0fb1e08b6350b560e8d5a1845e',
    'lib/timetable/solver.ts': '42af9d67757368cfceba5213960411dbd56f79da65778828a48f3e376521eda3',
    'lib/generation/room-allocation.ts': '5fbb56b17cae9b2caa8cc091cbc28b8ac5da19ebf15bbb0adac752792239f178',
    'lib/generation/novelty-gate.ts': 'e1547a8e566f78f3c138b0d0911ea34d6ba7f74be7a942f70545c8c76d65525f',
    'lib/generation/persistence.ts': '6bcb036faee243640d38efd52db74c1fbc257412a4349e84a996d78082602eb2',
  };
  for (const [relPath, sha] of Object.entries(expected)) {
    const actual = crypto.createHash('sha256').update(fs.readFileSync(relPath)).digest('hex');
    assert.equal(actual, sha, `V1 file ${relPath} was modified!`);
  }
});

test('TEST P: Database isolation — all V2 collection names are strictly V2-prefixed', () => {
  for (const colName of Object.values(V2_COL)) {
    assert.match(colName, /^v2[A-Z]/, `Collection ${colName} must be V2-prefixed`);
  }
});

test('TEST Q: Novelty rejects exact duplicates and enforces >= 20% novelty on Regenerate V2', () => {
  const cmrs = [
    makeCmr('c-1', 'CS-3101', 'LECTURE', 4, { pps: 2 }),
    makeCmr('c-2', 'CS-3102', 'LAB', 4),
    makeCmr('c-3', 'E-3101', 'LISTENING', 2),
  ];
  const tas = [
    makeTA('c-1', 'CS-3101', 'sec-A', 'A', ['st-1'], ['L1']),
    makeTA('c-2', 'CS-3102', 'sec-A', 'A', ['st-2'], ['L2']),
    makeTA('c-3', 'E-3101', 'sec-A', 'A', ['st-3'], ['L3']),
  ];
  const first = solveTimetableV2({
    semesterId: 'sem-5',
    semesterNo: 5,
    cmrs,
    combinedClasses: [],
    teachingAssignments: tas,
    rooms: TEST_ROOMS,
    sectionRooms: TEST_SECTION_ROOMS,
    randomSeed: 707,
  });
  assert.equal(first.ok, true);
  if (!first.ok) return;

  // Exact duplicate check must reject
  const dupCheck = checkV2Novelty(computeV2StructuralIdentity(first.sessions), [
    { structuralIdentity: first.structuralIdentity, structuralEntries: first.structuralEntries },
  ]);
  assert.equal(dupCheck.ok, false);
  assert.equal(dupCheck.isExactDuplicate, true);

  // Regeneration against first's history must produce >= 20% novel timetable
  const second = solveTimetableV2({
    semesterId: 'sem-5',
    semesterNo: 5,
    cmrs,
    combinedClasses: [],
    teachingAssignments: tas,
    rooms: TEST_ROOMS,
    sectionRooms: TEST_SECTION_ROOMS,
    previousV2History: [
      { structuralIdentity: first.structuralIdentity, structuralEntries: first.structuralEntries },
    ],
    randomSeed: 707, // even starting from same seed, retry loop rotates seed to find novel solution
  });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.notEqual(second.structuralIdentity, first.structuralIdentity);
  assert.ok(second.noveltyScore >= 0.2);
});
