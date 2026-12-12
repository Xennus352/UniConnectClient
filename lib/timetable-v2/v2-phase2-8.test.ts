import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  auditGlobalResourceConflicts,
  buildHypotheticalLabRooms,
  solveGlobalTimetableV2,
} from './global-solver';
import type {
  V2CourseMeetingRequirement,
  V2GlobalSemesterInput,
  V2RoomRef,
  V2TeachingAssignment,
} from './types';

const OFFICIAL_ROOMS: V2RoomRef[] = [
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

function mkLabCmr(id: string, code: string, semId: string, semNo: number, total = 4): V2CourseMeetingRequirement {
  return {
    _id: id,
    courseId: `c-${code}`,
    courseCode: code,
    courseName: code,
    semesterId: semId,
    semesterNo: semNo,
    sectionId: null,
    sectionName: null,
    meetingType: 'LAB',
    totalWeeklyPeriods: total,
    resolvedDistribution: [{ sessionsPerWeek: total / 2, periodsPerSession: 2 }],
    distributionSource: 'AUTO',
    flexibleDistribution: false,
    combinedEligible: false,
    roomTypeRequirement: 'LAB',
    createdAt: '',
    updatedAt: '',
  };
}

function mkTa(id: string, code: string, semId: string, semNo: number, sec: string, staffId: string): V2TeachingAssignment {
  return {
    _id: id,
    courseId: `c-${code}`,
    courseCode: code,
    semesterId: semId,
    semesterNo: semNo,
    sectionId: `sec-${sec}`,
    sectionName: sec,
    staffIds: [staffId],
    staffNames: [staffId],
    createdAt: '',
    updatedAt: '',
  };
}

test('P2.8-CAPACITY-GUARD: OFFICIAL mode rejects hypotheticalExtraLabs > 0; hypothetical rooms are marked isHypothetical', () => {
  const hyp = buildHypotheticalLabRooms(2);
  assert.equal(hyp.length, 2);
  assert.equal(hyp[0].isHypothetical, true);
  assert.ok(hyp[0]._id.startsWith('sim-hypothetical-lab-'));

  const sem1: V2GlobalSemesterInput = {
    semesterId: 'semester-1',
    semesterNo: 1,
    cmrs: [mkLabCmr('c1', 'CST-1154', 'semester-1', 1, 4)],
    combinedClasses: [],
    teachingAssignments: [mkTa('t1', 'CST-1154', 'semester-1', 1, 'A', 'st-1')],
  };
  const rejected = solveGlobalTimetableV2({
    semesters: [sem1],
    officialRooms: OFFICIAL_ROOMS,
    sectionRooms: [],
    mode: 'OFFICIAL',
    hypotheticalExtraLabs: 1,
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reasonCode, 'OFFICIAL_MODE_HYPOTHETICAL_FORBIDDEN');
  assert.equal(rejected.publishable, false);
});

test('P2.8-GLOBAL-MULTI-SEM: Shared lecturer & physical room across Sem 1 and Sem 3 are clash-free + residual LMS/Assignment placed strictly in free cells', () => {
  const sem1: V2GlobalSemesterInput = {
    semesterId: 'semester-1',
    semesterNo: 1,
    cmrs: [mkLabCmr('c-s1', 'CST-1154', 'semester-1', 1, 4)],
    combinedClasses: [],
    teachingAssignments: [
      mkTa('t-s1-A', 'CST-1154', 'semester-1', 1, 'A', 'st-shared'),
      mkTa('t-s1-B', 'CST-1154', 'semester-1', 1, 'B', 'st-nilar'),
      mkTa('t-s1-C', 'CST-1154', 'semester-1', 1, 'C', 'st-nilar'),
    ],
  };
  const sem3: V2GlobalSemesterInput = {
    semesterId: 'semester-3',
    semesterNo: 3,
    cmrs: [mkLabCmr('c-s3', 'CST-2113', 'semester-3', 3, 4)],
    combinedClasses: [],
    teachingAssignments: [
      mkTa('t-s3-A', 'CST-2113', 'semester-3', 3, 'A', 'st-shared'),
      mkTa('t-s3-B', 'CST-2113', 'semester-3', 3, 'B', 'st-other'),
    ],
  };

  const res = solveGlobalTimetableV2({
    semesters: [sem1, sem3],
    officialRooms: OFFICIAL_ROOMS,
    sectionRooms: [],
    mode: 'OFFICIAL',
    includeResidualActivities: true,
    randomSeed: 202628,
  });
  assert.equal(res.ok, true, res.message);
  assert.equal(res.simulationOnly, false);
  assert.equal(res.statusTag, 'OFFICIAL');
  assert.equal(res.publishable, true);
  assert.equal(res.globalLecturerConflicts, 0);
  assert.equal(res.globalRoomConflicts, 0);
  assert.equal(res.semesters.length, 2);

  const allAcad = res.semesters.flatMap((s) => s.academicSessions);
  const audit = auditGlobalResourceConflicts(allAcad);
  assert.equal(audit.lecturerConflicts.length, 0);
  assert.equal(audit.roomConflicts.length, 0);

  // Verify residual LMS/Assignment filled all 26 free cells per section (4 academic + 26 residual = 30)
  for (const sem of res.semesters) {
    assert.equal(sem.residualPlacement?.ok, true);
    for (const sum of sem.residualPlacement?.sectionSummaries ?? []) {
      assert.equal(sum.academicOccupiedPeriods, 4);
      assert.equal(sum.placedLmsPeriods + sum.placedAssignmentPeriods, 26);
      assert.equal(sum.remainingFreeCells, 0);
    }
  }
});

test('P2.8-SIMULATION-CAPACITY: 1-lab official inventory fails >15 blocks with PROVEN_INFEASIBLE; SIMULATION +1 hypothetical lab succeeds as SIMULATION_ONLY (unpublishable)', () => {
  const oneLabRooms: V2RoomRef[] = [
    ...OFFICIAL_ROOMS.filter((r) => r.roomType !== 'LAB'),
    OFFICIAL_ROOMS.find((r) => r.roomNumber === 'MB-106')!,
  ];
  // 16 blocks across 2 semesters (> 15 theoretical blocks in 1 lab, <= 30 blocks in 2 labs)
  const sem1: V2GlobalSemesterInput = {
    semesterId: 'semester-1',
    semesterNo: 1,
    cmrs: [mkLabCmr('c1', 'L1', 'semester-1', 1, 4), mkLabCmr('c2', 'L2', 'semester-1', 1, 4)],
    combinedClasses: [],
    teachingAssignments: [
      mkTa('t1a', 'L1', 'semester-1', 1, 'A', 'st-1'),
      mkTa('t1b', 'L1', 'semester-1', 1, 'B', 'st-2'),
      mkTa('t2a', 'L2', 'semester-1', 1, 'A', 'st-3'),
      mkTa('t2b', 'L2', 'semester-1', 1, 'B', 'st-4'),
    ],
  };
  const sem3: V2GlobalSemesterInput = {
    semesterId: 'semester-3',
    semesterNo: 3,
    cmrs: [mkLabCmr('c3', 'L3', 'semester-3', 3, 4), mkLabCmr('c4', 'L4', 'semester-3', 3, 4)],
    combinedClasses: [],
    teachingAssignments: [
      mkTa('t3a', 'L3', 'semester-3', 3, 'A', 'st-5'),
      mkTa('t3b', 'L3', 'semester-3', 3, 'B', 'st-6'),
      mkTa('t4a', 'L4', 'semester-3', 3, 'A', 'st-7'),
      mkTa('t4b', 'L4', 'semester-3', 3, 'B', 'st-8'),
    ],
  };

  // Official mode with 1 lab (max 15 theoretical blocks < 16 required) -> PROVEN_INFEASIBLE
  const officialFail = solveGlobalTimetableV2({
    semesters: [sem1, sem3],
    officialRooms: oneLabRooms,
    sectionRooms: [],
    mode: 'OFFICIAL',
    randomSeed: 202628,
  });
  assert.equal(officialFail.ok, false);
  assert.equal(officialFail.outcome, 'PROVEN_INFEASIBLE');
  assert.equal(officialFail.reasonCode, 'PROVEN_INFEASIBLE_GLOBAL_LAB_CAPACITY');

  // Simulation mode with +1 hypothetical lab (max 20 blocks >= 12 required) -> SUCCESS, SIMULATION_ONLY, publishable=false
  const simOk = solveGlobalTimetableV2({
    semesters: [sem1, sem3],
    officialRooms: oneLabRooms,
    sectionRooms: [],
    mode: 'SIMULATION',
    hypotheticalExtraLabs: 1,
    randomSeed: 202628,
  });
  assert.equal(simOk.ok, true, simOk.message);
  assert.equal(simOk.simulationOnly, true);
  assert.equal(simOk.statusTag, 'SIMULATION_ONLY');
  assert.equal(simOk.publishable, false);
  assert.equal(simOk.officialLabRoomCount, 1);
  assert.equal(simOk.hypotheticalLabRoomCount, 1);
  assert.equal(simOk.globalLecturerConflicts, 0);
  assert.equal(simOk.globalRoomConflicts, 0);
});
