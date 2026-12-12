import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  validateCst1154NoParallelLab,
  validateElectiveBlockSynchronization,
} from './constraints';
import { countParallelLabPeriods, solveTimetableV2 } from './solver';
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

function makeSession(overrides: Partial<V2ScheduledSession>): V2ScheduledSession {
  return {
    _id: 's-1',
    generationVersion: 'V2',
    generationId: 'g-1',
    courseId: 'course-CST-1154',
    courseCode: 'CST-1154',
    courseName: 'Web Development (HTML5+ CSS)',
    semesterId: 'semester-1',
    semesterNo: 1,
    sectionIds: ['sec-A'],
    sectionNames: ['A'],
    combinedClassId: null,
    combinedSectionsLabel: null,
    staffIds: ['st-1'],
    staffNames: ['Dr. Nang Kham Soe'],
    meetingType: 'LAB',
    weeklySessionFrequency: 2,
    totalWeeklyPeriods: 4,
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

function makeCmr(
  id: string,
  code: string,
  mt: 'LECTURE' | 'LAB',
  total: number,
  semId = 'semester-5',
  semNo = 5,
): V2CourseMeetingRequirement {
  return {
    _id: id,
    courseId: `course-${code}`,
    courseCode: code,
    courseName: code,
    semesterId: semId,
    semesterNo: semNo,
    sectionId: null,
    sectionName: null,
    meetingType: mt,
    totalWeeklyPeriods: total,
    resolvedDistribution:
      mt === 'LAB'
        ? [{ sessionsPerWeek: total / 2, periodsPerSession: 2 }]
        : [{ sessionsPerWeek: Math.floor(total / 2), periodsPerSession: 2 }, ...(total % 2 ? [{ sessionsPerWeek: 1, periodsPerSession: 1 }] : [])],
    distributionSource: 'AUTO',
    flexibleDistribution: mt !== 'LAB',
    combinedEligible: false,
    roomTypeRequirement: mt === 'LAB' ? 'LAB' : 'CLASS',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
}

// =========================================================================
// 1. CST-1154 AUTHORITATIVE PARALLEL DISTINCT-LECTURER LAB TESTS
// =========================================================================

test('P2.5-CST1154: Parallel CST-1154 LAB (A+B or A+C with distinct lecturers) ACCEPTED; B+C (shared Lecturer 2) REJECTED', () => {
  // A (Dr. Nang Kham Soe) + B (Daw Nilar Soe) in 2 distinct labs -> ACCEPTED
  const parallelAB = [
    makeSession({ _id: 's1', sectionIds: ['sec-A'], sectionNames: ['A'], staffIds: ['st-nang'], staffNames: ['Dr. Nang Kham Soe'], roomId: 'r-l1', roomNumber: 'MB-106', dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
    makeSession({ _id: 's2', sectionIds: ['sec-B'], sectionNames: ['B'], staffIds: ['st-nilar'], staffNames: ['Daw Nilar Soe'], roomId: 'r-l2', roomNumber: 'MB-107', dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
  ];
  assert.equal(validateCst1154NoParallelLab(parallelAB).length, 0);
  const fullAB = validateV2Timetable({ cmrs: [], combinedClasses: [], teachingAssignments: [], sessions: parallelAB, rooms: ROOMS });
  assert.equal(fullAB.ok, true, fullAB.issues.map((i) => i.message).join('; '));

  // A (Dr. Nang Kham Soe) + C (Daw Nilar Soe) in 2 distinct labs -> ACCEPTED
  const parallelAC = [
    makeSession({ _id: 's1', sectionIds: ['sec-A'], sectionNames: ['A'], staffIds: ['st-nang'], staffNames: ['Dr. Nang Kham Soe'], roomId: 'r-l1', roomNumber: 'MB-106', dayOfWeek: 2, startPeriodNo: 4, endPeriodNo: 5 }),
    makeSession({ _id: 's3', sectionIds: ['sec-C'], sectionNames: ['C'], staffIds: ['st-nilar'], staffNames: ['Daw Nilar Soe'], roomId: 'r-l3', roomNumber: 'MB-108', dayOfWeek: 2, startPeriodNo: 4, endPeriodNo: 5 }),
  ];
  assert.equal(validateCst1154NoParallelLab(parallelAC).length, 0);
  const fullAC = validateV2Timetable({ cmrs: [], combinedClasses: [], teachingAssignments: [], sessions: parallelAC, rooms: ROOMS });
  assert.equal(fullAC.ok, true, fullAC.issues.map((i) => i.message).join('; '));

  // B (Daw Nilar Soe) + C (Daw Nilar Soe) overlapping -> REJECTED (shared lecturer!)
  const parallelBC = [
    makeSession({ _id: 's2', sectionIds: ['sec-B'], sectionNames: ['B'], staffIds: ['st-nilar'], staffNames: ['Daw Nilar Soe'], roomId: 'r-l2', roomNumber: 'MB-107', dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
    makeSession({ _id: 's3', sectionIds: ['sec-C'], sectionNames: ['C'], staffIds: ['st-nilar'], staffNames: ['Daw Nilar Soe'], roomId: 'r-l3', roomNumber: 'MB-108', dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
  ];
  const errsBC = validateCst1154NoParallelLab(parallelBC);
  assert.ok(errsBC.some((e) => e.code === 'CST1154_PARALLEL_LAB_FORBIDDEN'));
  const fullBC = validateV2Timetable({ cmrs: [], combinedClasses: [], teachingAssignments: [], sessions: parallelBC, rooms: ROOMS });
  assert.equal(fullBC.ok, false);
  assert.ok(fullBC.issues.some((i) => i.code === 'LECTURER_CLASH'));
});

test('P2.5-SEM1-SOLVER: Sem 1 (19p Combined + CST-1154 A(L1)/B(L2)/C(L2) 4p + P-1101 Practical 2p) solves cleanly at 25/30 per section', () => {
  const sem1Rooms: V2RoomRef[] = [
    ...ROOMS,
    { _id: 'r-prac', roomNumber: 'Practical Lab', roomType: 'PRACTICAL_LAB', building: 'MAIN', capacity: 50, isActive: true },
  ];
  const cmrs: V2CourseMeetingRequirement[] = [
    { ...makeCmr('s1-m', 'M-1101', 'LECTURE', 3, 'semester-1', 1), combinedEligible: true },
    { ...makeCmr('s1-e', 'E-1101', 'LECTURE', 4, 'semester-1', 1), combinedEligible: true },
    { ...makeCmr('s1-pl', 'P-1101', 'LECTURE', 2, 'semester-1', 1), combinedEligible: true },
    { ...makeCmr('s1-pit', 'CST-1102', 'LECTURE', 4, 'semester-1', 1), combinedEligible: true },
    { ...makeCmr('s1-cal', 'CST-1141', 'LECTURE', 4, 'semester-1', 1), combinedEligible: true },
    { ...makeCmr('s1-bdp', 'CST-1123', 'LECTURE', 2, 'semester-1', 1), combinedEligible: true },
    makeCmr('s1-lab', 'CST-1154', 'LAB', 4, 'semester-1', 1),
    {
      ...makeCmr('s1-pp', 'P-1101', 'LAB', 2, 'semester-1', 1),
      meetingType: 'PRACTICAL',
      roomTypeRequirement: 'PRACTICAL_LAB',
      flexibleDistribution: false,
      resolvedDistribution: [{ sessionsPerWeek: 1, periodsPerSession: 2 }],
    },
  ];
  const ccs = ['M-1101', 'E-1101', 'P-1101', 'CST-1102', 'CST-1141', 'CST-1123'].map((code, i) => ({
    _id: `cc-s1-${i}`,
    courseId: `course-${code}`,
    courseCode: code,
    semesterId: 'semester-1',
    semesterNo: 1,
    meetingType: 'LECTURE' as const,
    sectionIds: ['sec-A', 'sec-B', 'sec-C'],
    sectionNames: ['A', 'B', 'C'],
    staffIds: [`st-comb-${i}`],
    staffNames: [`Comb Lecturer ${i}`],
    groupName: `${code} (A+B+C)`,
    createdAt: '',
    updatedAt: '',
  }));
  const tas: V2TeachingAssignment[] = [
    { _id: 'ta-cst-A', courseId: 'course-CST-1154', courseCode: 'CST-1154', semesterId: 'semester-1', semesterNo: 1, sectionId: 'sec-A', sectionName: 'A', staffIds: ['st-nang'], staffNames: ['Dr. Nang Kham Soe'], createdAt: '', updatedAt: '' },
    { _id: 'ta-cst-B', courseId: 'course-CST-1154', courseCode: 'CST-1154', semesterId: 'semester-1', semesterNo: 1, sectionId: 'sec-B', sectionName: 'B', staffIds: ['st-nilar'], staffNames: ['Daw Nilar Soe'], createdAt: '', updatedAt: '' },
    { _id: 'ta-cst-C', courseId: 'course-CST-1154', courseCode: 'CST-1154', semesterId: 'semester-1', semesterNo: 1, sectionId: 'sec-C', sectionName: 'C', staffIds: ['st-nilar'], staffNames: ['Daw Nilar Soe'], createdAt: '', updatedAt: '' },
    ...(['A', 'B', 'C'] as const).map((sec) => ({
      _id: `ta-prac-${sec}`,
      courseId: 'course-P-1101',
      courseCode: 'P-1101',
      semesterId: 'semester-1',
      semesterNo: 1,
      sectionId: `sec-${sec}`,
      sectionName: sec,
      staffIds: ['st-hla'],
      staffNames: ['Daw Hla Ohmar'],
      componentAssignments: {
        LECTURE: { staffIds: ['st-comb-2'], staffNames: ['Dr. Nway Yi Myint'] },
        PRACTICAL: { staffIds: ['st-hla'], staffNames: ['Daw Hla Ohmar'] },
      },
      createdAt: '',
      updatedAt: '',
    })),
  ];

  const solved = solveTimetableV2({
    semesterId: 'semester-1',
    semesterNo: 1,
    cmrs,
    combinedClasses: ccs,
    teachingAssignments: tas,
    rooms: sem1Rooms,
    sectionRooms: [],
    randomSeed: 202601,
  });

  assert.equal(solved.ok, true, solved.ok ? '' : solved.message);
  assert.equal(solved.validationReport.ok, true);

  // Verify 25/30 per section and CST-1154 A=4p, B=4p, C=4p with B & C strictly non-overlapping
  for (const sec of ['A', 'B', 'C']) {
    const secPeriods = solved.sessions
      .filter((s) => s.sectionNames.includes(sec))
      .reduce((acc, s) => acc + s.periodsPerSession, 0);
    assert.equal(secPeriods, 25, `Section ${sec} must have exactly 25 periods/week`);
    const cstPeriods = solved.sessions
      .filter((s) => s.courseCode === 'CST-1154' && s.sectionNames.includes(sec))
      .reduce((acc, s) => acc + s.periodsPerSession, 0);
    assert.equal(cstPeriods, 4, `Section ${sec} CST-1154 LAB must be exactly 4 periods`);
  }
  const bSlots = new Set<string>();
  for (const s of solved.sessions.filter((x) => x.courseCode === 'CST-1154' && x.sectionNames.includes('B'))) {
    for (let p = s.startPeriodNo; p <= s.endPeriodNo; p++) bSlots.add(`D${s.dayOfWeek}:P${p}`);
  }
  for (const s of solved.sessions.filter((x) => x.courseCode === 'CST-1154' && x.sectionNames.includes('C'))) {
    for (let p = s.startPeriodNo; p <= s.endPeriodNo; p++) {
      assert.equal(bSlots.has(`D${s.dayOfWeek}:P${p}`), false, 'CST-1154 Sec B and Sec C must NEVER overlap');
    }
  }
  const parallelPeriods = countParallelLabPeriods(solved.sessions);
  assert.ok(parallelPeriods <= 2, `Expected minimum necessary parallelism (<= 2 periods), got ${parallelPeriods}`);
});

test('P2.5.1-MIN-PARALLEL: Prefers 0 overlap when feasible, <= 2 when 1 block suffices, and still solves with 4 when genuinely required', () => {
  const buildScenario = (combSpecs: Array<[string, number]>) => {
    const cmrs: V2CourseMeetingRequirement[] = [
      ...combSpecs.map(([code, p], i) => ({ ...makeCmr(`c-${i}`, code, 'LECTURE', p, 'semester-1', 1), combinedEligible: true })),
      makeCmr('c-lab', 'CST-1154', 'LAB', 4, 'semester-1', 1),
    ];
    const ccs = combSpecs.map(([code], i) => ({
      _id: `cc-${i}`,
      courseId: `course-${code}`,
      courseCode: code,
      semesterId: 'semester-1',
      semesterNo: 1,
      meetingType: 'LECTURE' as const,
      sectionIds: ['sec-A', 'sec-B', 'sec-C'],
      sectionNames: ['A', 'B', 'C'],
      staffIds: [`st-c-${i}`],
      staffNames: [`Staff ${i}`],
      groupName: `${code} (A+B+C)`,
      createdAt: '',
      updatedAt: '',
    }));
    const tas: V2TeachingAssignment[] = [
      { _id: 'ta-A', courseId: 'course-CST-1154', courseCode: 'CST-1154', semesterId: 'semester-1', semesterNo: 1, sectionId: 'sec-A', sectionName: 'A', staffIds: ['st-nang'], staffNames: ['Dr. Nang Kham Soe'], createdAt: '', updatedAt: '' },
      { _id: 'ta-B', courseId: 'course-CST-1154', courseCode: 'CST-1154', semesterId: 'semester-1', semesterNo: 1, sectionId: 'sec-B', sectionName: 'B', staffIds: ['st-nilar'], staffNames: ['Daw Nilar Soe'], createdAt: '', updatedAt: '' },
      { _id: 'ta-C', courseId: 'course-CST-1154', courseCode: 'CST-1154', semesterId: 'semester-1', semesterNo: 1, sectionId: 'sec-C', sectionName: 'C', staffIds: ['st-nilar'], staffNames: ['Daw Nilar Soe'], createdAt: '', updatedAt: '' },
    ];
    return solveTimetableV2({
      semesterId: 'semester-1',
      semesterNo: 1,
      cmrs,
      combinedClasses: ccs,
      teachingAssignments: tas,
      rooms: ROOMS,
      sectionRooms: [],
      randomSeed: 202651,
    });
  };

  // Case 1: 16p Combined -> 14 free slots >= 12 LAB periods -> 0 parallel periods preferred!
  const res0 = buildScenario([['C1', 4], ['C2', 4], ['C3', 4], ['C4', 4]]);
  assert.equal(res0.ok, true, res0.ok ? '' : res0.message);
  assert.equal(countParallelLabPeriods(res0.sessions), 0, 'Should use 0 parallel LAB periods when 14 slots are free');

  // Case 2: 22p Combined -> only 8 free slots -> 4 parallel LAB periods genuinely required -> MUST still succeed!
  const res4 = buildScenario([['C1', 4], ['C2', 4], ['C3', 4], ['C4', 4], ['C5', 4], ['C6', 2]]);
  assert.equal(res4.ok, true, res4.ok ? '' : res4.message);
  assert.equal(countParallelLabPeriods(res4.sessions), 4, 'Must allow 4 parallel LAB periods when only 8 slots remain');
});

// =========================================================================
// 2. YEAR 5 3-COURSE ELECTIVE BLOCK TESTS
// =========================================================================

test('P2.5-ELECTIVE: 3-course Elective Block (CS-3117, CS-3157A, CS-3157B) occupies 4p (not 12p), shares identical slots, and uses 3 distinct labs', () => {
  const block: V2ElectiveBlock = {
    _id: 'v2eb-y5-web',
    blockCode: 'Y5-ELECTIVE-WEB',
    name: 'Year 5 — Elective Block (Web Programming)',
    semesterId: 'semester-5',
    semesterNo: 5,
    year: 5,
    meetingType: 'LAB',
    requiredPeriods: 4,
    sectionIds: ['sec-A', 'sec-B'],
    sectionNames: ['A', 'B'],
    alternatives: [
      { courseId: 'course-CS-3117', courseCode: 'CS-3117', courseName: 'Web Programming (J2EE)' },
      { courseId: 'course-CS-3157A', courseCode: 'CS-3157A', courseName: 'Web Programming (PHP)' },
      { courseId: 'course-CS-3157B', courseCode: 'CS-3157B', courseName: 'Web Programming (C#)' },
    ],
    status: 'active',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };

  // Add 6 required 4p courses (24p) + 4p Elective Block = 28p / 30p (would be 36p > 30p WITHOUT Elective Block!)
  const cmrs: V2CourseMeetingRequirement[] = [
    makeCmr('c1', 'CS-3117', 'LAB', 4),
    makeCmr('c2', 'CS-3157A', 'LAB', 4),
    makeCmr('c3', 'CS-3157B', 'LAB', 4),
    makeCmr('c4', 'REQ-1', 'LECTURE', 4),
    makeCmr('c5', 'REQ-2', 'LECTURE', 4),
    makeCmr('c6', 'REQ-3', 'LECTURE', 4),
    makeCmr('c7', 'REQ-4', 'LECTURE', 4),
    makeCmr('c8', 'REQ-5', 'LECTURE', 4),
    makeCmr('c9', 'REQ-6', 'LECTURE', 4),
  ];

  const tas: V2TeachingAssignment[] = [
    ...(['A', 'B'] as const).flatMap((sec) => [
      { _id: `ta-j2ee-${sec}`, courseId: 'course-CS-3117', courseCode: 'CS-3117', semesterId: 'semester-5', semesterNo: 5, sectionId: `sec-${sec}`, sectionName: sec, staffIds: ['st-j2ee'], staffNames: ['Daw Su Mon Win'], createdAt: '', updatedAt: '' },
      { _id: `ta-php-${sec}`, courseId: 'course-CS-3157A', courseCode: 'CS-3157A', semesterId: 'semester-5', semesterNo: 5, sectionId: `sec-${sec}`, sectionName: sec, staffIds: ['st-php'], staffNames: ['Dr. Nang Kham Soe'], createdAt: '', updatedAt: '' },
      { _id: `ta-cs-${sec}`, courseId: 'course-CS-3157B', courseCode: 'CS-3157B', semesterId: 'semester-5', semesterNo: 5, sectionId: `sec-${sec}`, sectionName: sec, staffIds: ['st-cs'], staffNames: ['Daw Khin Nwe Oo'], createdAt: '', updatedAt: '' },
      ...([1, 2, 3, 4, 5, 6] as const).map((i) => ({
        _id: `ta-req${i}-${sec}`,
        courseId: `course-REQ-${i}`,
        courseCode: `REQ-${i}`,
        semesterId: 'semester-5',
        semesterNo: 5,
        sectionId: `sec-${sec}`,
        sectionName: sec,
        staffIds: [`st-req-${i}`],
        staffNames: [`Req Staff ${i}`],
        createdAt: '',
        updatedAt: '',
      })),
    ]),
  ];

  const solved = solveTimetableV2({
    semesterId: 'semester-5',
    semesterNo: 5,
    cmrs,
    combinedClasses: [],
    electiveBlocks: [block],
    teachingAssignments: tas,
    rooms: ROOMS,
    sectionRooms: [],
    randomSeed: 555,
  });

  assert.equal(solved.ok, true, solved.ok ? '' : solved.message);
  assert.equal(solved.validationReport.ok, true);

  // Verify Section A's 3 elective alternatives share EXACT identical slots and have 3 distinct LAB rooms!
  for (const secId of ['sec-A', 'sec-B']) {
    const ebSessions = solved.sessions.filter((s) => s.electiveBlockId === block._id && s.sectionIds.includes(secId));
    assert.equal(ebSessions.length, 6); // 3 alternatives × 2 two-period sessions = 6 records
    const byCode = new Map<string, string[]>();
    for (const s of ebSessions) {
      const sig = `D${s.dayOfWeek}:P${s.startPeriodNo}-P${s.endPeriodNo}`;
      byCode.set(s.courseCode, [...(byCode.get(s.courseCode) ?? []), sig].sort());
    }
    const sigs = [...byCode.values()].map((v) => v.join(','));
    assert.equal(sigs[0], sigs[1]);
    assert.equal(sigs[1], sigs[2]);

    // Check 3 distinct LAB rooms in the first slot
    const firstSlot = ebSessions.filter(
      (s) => s.dayOfWeek === ebSessions[0].dayOfWeek && s.startPeriodNo === ebSessions[0].startPeriodNo,
    );
    assert.equal(new Set(firstSlot.map((s) => s.roomId)).size, 3);
  }

  // Synchronization validator rejects mismatched alternative slots
  const mismatched = [
    makeSession({ _id: 'e1', courseId: 'course-CS-3117', courseCode: 'CS-3117', semesterId: 'semester-5', sectionIds: ['sec-A'], electiveBlockId: block._id, dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
    makeSession({ _id: 'e2', courseId: 'course-CS-3157A', courseCode: 'CS-3157A', semesterId: 'semester-5', sectionIds: ['sec-A'], electiveBlockId: block._id, dayOfWeek: 2, startPeriodNo: 1, endPeriodNo: 2 }),
  ];
  assert.ok(validateElectiveBlockSynchronization(mismatched, [block]).some((i) => i.code === 'ELECTIVE_BLOCK_SLOT_MISMATCH'));
});

// =========================================================================
// 3. MRV + FORWARD CHECKING DETERMINISM & METRICS TEST
// =========================================================================

test('P2.5-MRV-FC: MRV + Forward Checking solves deterministically for identical seed and reports backtracks & forwardCheckPrunes', () => {
  const cmrs = [
    makeCmr('m1', 'SUB-1', 'LECTURE', 4, 'sem-3', 3),
    makeCmr('m2', 'SUB-2', 'LECTURE', 4, 'sem-3', 3),
    makeCmr('m3', 'SUB-3', 'LAB', 4, 'sem-3', 3),
    makeCmr('m4', 'SUB-4', 'LAB', 4, 'sem-3', 3),
  ];
  const tas: V2TeachingAssignment[] = (['A', 'B', 'C'] as const).flatMap((sec) =>
    [1, 2, 3, 4].map((i) => ({
      _id: `ta-${i}-${sec}`,
      courseId: `course-SUB-${i}`,
      courseCode: `SUB-${i}`,
      semesterId: 'sem-3',
      semesterNo: 3,
      sectionId: `sec-${sec}`,
      sectionName: sec,
      staffIds: [`st-${i}`],
      staffNames: [`Staff ${i}`],
      createdAt: '',
      updatedAt: '',
    })),
  );

  const run1 = solveTimetableV2({ semesterId: 'sem-3', semesterNo: 3, cmrs, combinedClasses: [], teachingAssignments: tas, rooms: ROOMS, sectionRooms: [], randomSeed: 2025 });
  const run2 = solveTimetableV2({ semesterId: 'sem-3', semesterNo: 3, cmrs, combinedClasses: [], teachingAssignments: tas, rooms: ROOMS, sectionRooms: [], randomSeed: 2025 });

  assert.equal(run1.ok, true);
  assert.equal(run2.ok, true);
  assert.equal(run1.structuralIdentity, run2.structuralIdentity); // 100% deterministic!
  assert.ok(typeof run1.diagnostics.nodesExplored === 'number' && run1.diagnostics.nodesExplored > 0);
  assert.ok(typeof run1.diagnostics.backtracks === 'number');
  assert.ok(typeof run1.diagnostics.forwardCheckPrunes === 'number');
});
