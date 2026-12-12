import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import * as XLSX from 'xlsx-js-style';
import { parseV2ExcelWorkbook } from './excel-import';
import { solveTimetableV2 } from './solver';
import {
  formatRational,
  isConfirmedPhysicsCourse,
  parseExplicitLecturerCell,
  resolveCombinedCoTeaching,
  resolvePhysicsComponentOwnership,
  resolveSeparateSectionOwnership,
  sumRationals,
} from './teaching-assignment-rules';
import type {
  V2CombinedClass,
  V2CourseMeetingRequirement,
  V2RoomRef,
  V2TeachingAssignment,
} from './types';

const REAL_WORKBOOK_PATH =
  'D:\\Download\\uniconnect-curriculum-template-all-departments-my (2).xlsx';

function makeWorkbookBuffer(
  aoa: unknown[][],
  merges: Array<{ s: { r: number; c: number }; e: { r: number; c: number } }> = [],
): Buffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  if (merges.length > 0) ws['!merges'] = merges;
  XLSX.utils.book_append_sheet(wb, ws, 'Curriculum Import');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

const TEST_ROOMS: V2RoomRef[] = [
  { _id: 'r-th1', roomNumber: 'TH-1', roomType: 'THEATRE', building: 'MAIN', capacity: 200, isActive: true },
  { _id: 'r-c1', roomNumber: 'MB-101', roomType: 'CLASS', building: 'MAIN', capacity: 60, isActive: true },
  { _id: 'r-c2', roomNumber: 'MB-102', roomType: 'CLASS', building: 'MAIN', capacity: 60, isActive: true },
  { _id: 'r-c3', roomNumber: 'MB-103', roomType: 'CLASS', building: 'MAIN', capacity: 60, isActive: true },
  { _id: 'r-l1', roomNumber: 'MB-106', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'r-l2', roomNumber: 'MB-107', roomType: 'LAB', building: 'MAIN', capacity: 50, isActive: true },
  { _id: 'r-prac', roomNumber: 'Practical Lab', roomType: 'PRACTICAL_LAB', building: 'MAIN', capacity: 50, isActive: true },
];

function makeCmr(
  id: string,
  code: string,
  mt: 'LECTURE' | 'LAB' | 'PRACTICAL',
  total: number,
  combinedEligible = false,
): V2CourseMeetingRequirement {
  return {
    _id: id,
    courseId: `course-${code}`,
    courseCode: code,
    courseName: code,
    semesterId: 'sem-1',
    semesterNo: 1,
    sectionId: null,
    sectionName: null,
    meetingType: mt,
    totalWeeklyPeriods: total,
    resolvedDistribution:
      mt === 'LAB'
        ? [{ sessionsPerWeek: total / 2, periodsPerSession: 2 }]
        : [
            ...(Math.floor(total / 2) > 0 ? [{ sessionsPerWeek: Math.floor(total / 2), periodsPerSession: 2 }] : []),
            ...(total % 2 ? [{ sessionsPerWeek: 1, periodsPerSession: 1 }] : []),
          ],
    distributionSource: 'AUTO',
    flexibleDistribution: mt !== 'LAB',
    combinedEligible,
    roomTypeRequirement: mt === 'LAB' ? 'LAB' : mt === 'PRACTICAL' ? 'PRACTICAL_LAB' : 'CLASS',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
}

// =========================================================================
// A. COMBINED CO-TEACHING WORKLOAD & SOLVER TESTS (Scenarios 1-7, 34, 38)
// =========================================================================

test('P2.3-A1..A4: Combined co-teaching exact rational workload credits (4/1, 4/2, 4/3, 5/2) sum to exact course periods', () => {
  const r4_1 = resolveCombinedCoTeaching({
    requiredPeriods: 4,
    sections: ['A', 'B'],
    lecturers: [{ staffId: 's1', staffName: 'Lecturer A' }],
  });
  assert.equal(r4_1.ok, true);
  assert.equal(r4_1.timetablePeriods, 4);
  assert.deepEqual(r4_1.workloadCredits[0].workloadPeriods, { numerator: 4, denominator: 1 });
  assert.deepEqual(r4_1.totalWorkloadPeriods, { numerator: 4, denominator: 1 });

  const r4_2 = resolveCombinedCoTeaching({
    requiredPeriods: 4,
    sections: ['A', 'B'],
    lecturers: [
      { staffId: 's1', staffName: 'Lecturer A' },
      { staffId: 's2', staffName: 'Lecturer B' },
    ],
  });
  assert.equal(r4_2.ok, true);
  assert.deepEqual(r4_2.workloadCredits.map((c) => c.workloadPeriods), [
    { numerator: 2, denominator: 1 },
    { numerator: 2, denominator: 1 },
  ]);
  assert.deepEqual(r4_2.totalWorkloadPeriods, { numerator: 4, denominator: 1 });

  const r4_3 = resolveCombinedCoTeaching({
    requiredPeriods: 4,
    sections: ['A', 'B'],
    lecturers: [
      { staffId: 's1', staffName: 'Lecturer A' },
      { staffId: 's2', staffName: 'Lecturer B' },
      { staffId: 's3', staffName: 'Lecturer C' },
    ],
  });
  assert.equal(r4_3.ok, true);
  assert.equal(r4_3.timetablePeriods, 4);
  for (const c of r4_3.workloadCredits) {
    assert.deepEqual(c.responsibilityShare, { numerator: 1, denominator: 3 });
    assert.deepEqual(c.workloadPeriods, { numerator: 4, denominator: 3 });
    assert.equal(formatRational(c.workloadPeriods), '4/3 (~1.33)');
  }
  // Exact rational sum === 4 (ZERO rounding drift!)
  assert.deepEqual(sumRationals(r4_3.workloadCredits.map((c) => c.workloadPeriods)), {
    numerator: 4,
    denominator: 1,
  });

  const r5_2 = resolveCombinedCoTeaching({
    requiredPeriods: 5,
    sections: ['A', 'B'],
    lecturers: [
      { staffId: 's1', staffName: 'Lecturer A' },
      { staffId: 's2', staffName: 'Lecturer B' },
    ],
  });
  assert.equal(r5_2.ok, true);
  assert.deepEqual(r5_2.workloadCredits.map((c) => c.workloadPeriods), [
    { numerator: 5, denominator: 2 },
    { numerator: 5, denominator: 2 },
  ]);
  assert.equal(r5_2.workloadCredits[0].workloadDecimal, 2.5);
  assert.deepEqual(r5_2.totalWorkloadPeriods, { numerator: 5, denominator: 1 });
});

test('P2.3-A5..A7 & F34/F38: Solver schedules Combined 4p / 3 lecturers as EXACTLY 4 timetable periods (not 12) and clash-checks all 3 co-teachers', () => {
  const cmrs = [
    makeCmr('cmr-3112', 'CST-3112', 'LECTURE', 4, true),
    makeCmr('cmr-other', 'CST-9999', 'LECTURE', 4, false),
  ];
  const combinedClasses: V2CombinedClass[] = [
    {
      _id: 'cc-3112',
      courseId: 'course-CST-3112',
      courseCode: 'CST-3112',
      courseName: 'Professional Ethics',
      semesterId: 'sem-1',
      semesterNo: 1,
      meetingType: 'LECTURE',
      sectionIds: ['sec-A', 'sec-B'],
      sectionNames: ['A', 'B'],
      staffIds: ['st-1', 'st-2', 'st-3'],
      staffNames: ['Lecturer A', 'Lecturer B', 'Lecturer C'],
      groupName: 'CST-3112 (A+B)',
      assignmentMode: 'COMBINED_CO_TEACHING',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
  ];
  // Lecturer C also teaches CST-9999 in Section C — solver must prevent co-teacher overlap!
  const tas: V2TeachingAssignment[] = [
    {
      _id: 'ta-other-C',
      courseId: 'course-CST-9999',
      courseCode: 'CST-9999',
      semesterId: 'sem-1',
      semesterNo: 1,
      sectionId: 'sec-C',
      sectionName: 'C',
      staffIds: ['st-3'],
      staffNames: ['Lecturer C'],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
  ];

  const solved = solveTimetableV2({
    semesterId: 'sem-1',
    semesterNo: 1,
    cmrs,
    combinedClasses,
    teachingAssignments: tas,
    rooms: TEST_ROOMS,
    sectionRooms: [],
    randomSeed: 2026,
  });

  assert.equal(solved.ok, true);
  const c3112Sessions = solved.sessions.filter((s) => s.courseCode === 'CST-3112');
  const totalScheduledPeriods = c3112Sessions.reduce((sum, s) => sum + s.periodsPerSession, 0);
  // MUST be 4 periods total — NEVER 12!
  assert.equal(totalScheduledPeriods, 4);
  for (const s of c3112Sessions) {
    assert.deepEqual(s.staffIds, ['st-1', 'st-2', 'st-3']);
    assert.deepEqual(s.sectionNames, ['A', 'B']);
    assert.equal(s.roomType, 'THEATRE');
  }
  // Verify zero overlap for co-teacher st-3 with CST-9999
  const st3Slots = new Set<string>();
  for (const s of solved.sessions.filter((x) => x.staffIds.includes('st-3'))) {
    for (let p = s.startPeriodNo; p <= s.endPeriodNo; p++) {
      const k = `${s.dayOfWeek}|${p}`;
      assert.ok(!st3Slots.has(k), `Co-teacher st-3 double-booked at ${k}`);
      st3Slots.add(k);
    }
  }
});

// =========================================================================
// B. SEPARATE SECTION OWNERSHIP & EXPLICIT OVERRIDE (Scenarios 8-15, 35)
// =========================================================================

test('P2.3-B8..B15: Deterministic auto-distribution (3->A/B/C, 2->A/B+C, 1->A+B+C), explicit override, unknown/unmapped rejection', () => {
  const L1 = { staffId: 's1', staffName: 'Lecturer A' };
  const L2 = { staffId: 's2', staffName: 'Lecturer B' };
  const L3 = { staffId: 's3', staffName: 'Lecturer C' };
  const L4 = { staffId: 's4', staffName: 'Lecturer D' };

  // 3 sections / 3 lecturers -> A->L1, B->L2, C->L3
  const auto3 = resolveSeparateSectionOwnership({
    sections: ['A', 'B', 'C'],
    periodsPerSection: 4,
    unprefixedLecturers: [L1, L2, L3],
  });
  assert.equal(auto3.ok, true);
  assert.equal(auto3.assignmentMode, 'AUTO_DISTRIBUTED');
  assert.equal(auto3.sectionOwners.A[0].staffId, 's1');
  assert.equal(auto3.sectionOwners.B[0].staffId, 's2');
  assert.equal(auto3.sectionOwners.C[0].staffId, 's3');
  assert.deepEqual(auto3.totalWorkloadPeriods, { numerator: 12, denominator: 1 });

  // 3 sections / 2 lecturers -> A->L1, B+C->L2
  const auto2 = resolveSeparateSectionOwnership({
    sections: ['A', 'B', 'C'],
    periodsPerSection: 4,
    unprefixedLecturers: [L1, L2],
  });
  assert.equal(auto2.ok, true);
  assert.equal(auto2.sectionOwners.A[0].staffId, 's1');
  assert.equal(auto2.sectionOwners.B[0].staffId, 's2');
  assert.equal(auto2.sectionOwners.C[0].staffId, 's2');
  const wL1 = auto2.workloadCredits.find((w) => w.staffId === 's1');
  const wL2 = auto2.workloadCredits.find((w) => w.staffId === 's2');
  assert.deepEqual(wL1?.workloadPeriods, { numerator: 4, denominator: 1 });
  assert.deepEqual(wL2?.workloadPeriods, { numerator: 8, denominator: 1 });

  // 3 sections / 1 lecturer -> A+B+C->L1
  const auto1 = resolveSeparateSectionOwnership({
    sections: ['A', 'B', 'C'],
    periodsPerSection: 4,
    unprefixedLecturers: [L1],
  });
  assert.equal(auto1.ok, true);
  assert.deepEqual(auto1.workloadCredits[0].sectionScope, ['A', 'B', 'C']);
  assert.deepEqual(auto1.workloadCredits[0].workloadPeriods, { numerator: 12, denominator: 1 });

  // > 3 lecturers requires manual review
  const auto4 = resolveSeparateSectionOwnership({
    sections: ['A', 'B', 'C'],
    periodsPerSection: 4,
    unprefixedLecturers: [L1, L2, L3, L4],
  });
  assert.equal(auto4.ok, false);
  assert.ok(auto4.issues.some((i) => i.code === 'MANUAL_REVIEW_REQUIRED'));

  // Explicit mapping overrides auto distribution
  const explicit = resolveSeparateSectionOwnership({
    sections: ['A', 'B', 'C'],
    periodsPerSection: 4,
    unprefixedLecturers: [L1, L2, L3],
    explicitSectionMap: { A: [L3], B: [L1], C: [L1] },
  });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.assignmentMode, 'SECTION_OWNERSHIP');
  assert.equal(explicit.sectionOwners.A[0].staffId, 's3');
  assert.equal(explicit.sectionOwners.B[0].staffId, 's1');
  assert.equal(explicit.sectionOwners.C[0].staffId, 's1');

  // Unknown section & unmapped section rejected
  const bad = resolveSeparateSectionOwnership({
    sections: ['A', 'B', 'C'],
    periodsPerSection: 4,
    explicitSectionMap: { A: [L1], D: [L2] },
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.issues.some((i) => i.code === 'UNKNOWN_SECTION_MAPPING'));
  assert.ok(bad.issues.some((i) => i.code === 'UNMAPPED_SECTIONS'));
});

// =========================================================================
// C. PHYSICS LECTURE / PRACTICAL OWNERSHIP & SOLVER (Scenarios 16-20, 36)
// =========================================================================

test('P2.3-C16..C20 & F36: Physics 1-lecturer, 2-lecturer (L1->LEC, L2->PRAC), explicit override, >2 review, and Solver 4p total', () => {
  assert.equal(isConfirmedPhysicsCourse('course-P-1101', 'P-1101'), true);
  assert.equal(isConfirmedPhysicsCourse('course-CST-2126', 'CST-2126'), false);

  const L1 = { staffId: 'st-p1', staffName: 'Dr. Nway Yi Myint' };
  const L2 = { staffId: 'st-p2', staffName: 'Daw Hla Ohmar' };
  const L3 = { staffId: 'st-p3', staffName: 'Extra Lecturer' };

  // Case 1: 1 lecturer owns Lecture + Practical (total = 4p)
  const one = resolvePhysicsComponentOwnership({
    courseId: 'course-P-1101',
    courseCode: 'P-1101',
    lecturePeriods: 2,
    practicalPeriods: 2,
    sections: ['A', 'B', 'C'],
    lecturers: [L1],
  });
  assert.equal(one.ok, true);
  assert.equal(one.lectureOwner?.staffId, 'st-p1');
  assert.equal(one.practicalOwner?.staffId, 'st-p1');
  assert.equal(one.totalTimetablePeriods, 4);
  assert.deepEqual(one.workloadCredits[0].workloadPeriods, { numerator: 4, denominator: 1 });

  // Case 2: 2 lecturers -> L1 owns LECTURE (2p), L2 owns PRACTICAL (2p)
  const two = resolvePhysicsComponentOwnership({
    courseId: 'course-P-1101',
    courseCode: 'P-1101',
    lecturePeriods: 2,
    practicalPeriods: 2,
    sections: ['A', 'B', 'C'],
    lecturers: [L1, L2],
  });
  assert.equal(two.ok, true);
  assert.equal(two.lectureOwner?.staffId, 'st-p1');
  assert.equal(two.practicalOwner?.staffId, 'st-p2');
  assert.deepEqual(two.workloadCredits[0].workloadPeriods, { numerator: 2, denominator: 1 });
  assert.deepEqual(two.workloadCredits[1].workloadPeriods, { numerator: 2, denominator: 1 });
  assert.deepEqual(two.totalWorkloadPeriods, { numerator: 4, denominator: 1 });

  // Case 3: Explicit component mapping takes precedence
  const explicit = resolvePhysicsComponentOwnership({
    courseId: 'course-P-1101',
    courseCode: 'P-1101',
    lecturePeriods: 2,
    practicalPeriods: 2,
    sections: ['A'],
    lecturers: [L1, L2],
    explicitLectureOwner: L2,
    explicitPracticalOwner: L1,
  });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.lectureOwner?.staffId, 'st-p2');
  assert.equal(explicit.practicalOwner?.staffId, 'st-p1');

  // Case 4: > 2 lecturers without explicit mapping requires review
  const three = resolvePhysicsComponentOwnership({
    courseId: 'course-P-1101',
    courseCode: 'P-1101',
    lecturePeriods: 2,
    practicalPeriods: 2,
    sections: ['A'],
    lecturers: [L1, L2, L3],
  });
  assert.equal(three.ok, false);
  assert.ok(three.issues.some((i) => i.code === 'MANUAL_REVIEW_REQUIRED'));

  // Solver verification: Physics 2p Lecture + 2p Practical for Section A produces EXACTLY 4 periods (L1=LEC, L2=PRAC)
  const physSolved = solveTimetableV2({
    semesterId: 'sem-1',
    semesterNo: 1,
    cmrs: [
      makeCmr('cmr-p-lec', 'P-1101', 'LECTURE', 2, false),
      makeCmr('cmr-p-prac', 'P-1101', 'PRACTICAL', 2, false),
    ],
    combinedClasses: [],
    teachingAssignments: [
      {
        _id: 'ta-p-A',
        courseId: 'course-P-1101',
        courseCode: 'P-1101',
        semesterId: 'sem-1',
        semesterNo: 1,
        sectionId: 'sec-A',
        sectionName: 'A',
        staffIds: ['st-p1', 'st-p2'],
        staffNames: ['Dr. Nway Yi Myint', 'Daw Hla Ohmar'],
        assignmentMode: 'COMPONENT_OWNERSHIP',
        componentAssignments: {
          LECTURE: { staffIds: ['st-p1'], staffNames: ['Dr. Nway Yi Myint'] },
          PRACTICAL: { staffIds: ['st-p2'], staffNames: ['Daw Hla Ohmar'] },
        },
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ],
    rooms: TEST_ROOMS,
    sectionRooms: [],
    randomSeed: 77,
  });

  assert.equal(physSolved.ok, true);
  const lecSessions = physSolved.sessions.filter((s) => s.meetingType === 'LECTURE');
  const pracSessions = physSolved.sessions.filter((s) => s.meetingType === 'PRACTICAL');
  assert.equal(lecSessions.reduce((sum, s) => sum + s.periodsPerSession, 0), 2);
  assert.equal(pracSessions.reduce((sum, s) => sum + s.periodsPerSession, 0), 2);
  assert.deepEqual(lecSessions[0].staffIds, ['st-p1']);
  assert.deepEqual(pracSessions[0].staffIds, ['st-p2']);
});

// =========================================================================
// D. EXCEL EXPLICIT MAPPING & REAL WORKBOOK VERIFICATION (Scenarios 21-27)
// =========================================================================

test('P2.3-D21..D26: Strict Excel section prefix parsing, validation, explicit precedence & real workbook Rule B/C', () => {
  // Valid explicit A/B/C with mixed case & whitespace
  const pOk = parseExplicitLecturerCell(' a : Lecturer A ; B:  Lecturer B \n c : Lecturer C ', ['A', 'B', 'C']);
  assert.equal(pOk.isExplicitSectionMapped, true);
  assert.equal(pOk.issues.length, 0);
  assert.deepEqual(pOk.explicitBySection, {
    A: ['Lecturer A'],
    B: ['Lecturer B'],
    C: ['Lecturer C'],
  });

  // Unknown section prefix D rejected
  const pUnknown = parseExplicitLecturerCell('A: Lecturer A; D: Lecturer B', ['A', 'B', 'C']);
  assert.ok(pUnknown.issues.some((i) => i.code === 'UNKNOWN_SECTION_MAPPING'));
  assert.ok(pUnknown.issues.some((i) => i.code === 'UNMAPPED_SECTIONS'));

  // Duplicate section mapping rejected
  const pDup = parseExplicitLecturerCell('A: Lecturer A; A: Lecturer B; B: L2; C: L3', ['A', 'B', 'C']);
  assert.ok(pDup.issues.some((i) => i.code === 'DUPLICATE_SECTION_MAPPING'));

  // Explicit mapping in Excel workbook is NEVER overwritten by auto distribution
  const wbBuf = makeWorkbookBuffer([
    ['Department', 'Course Code', 'Semester', 'Meeting Type', 'Total Weekly Periods', 'Combined', 'Sections', 'Lecturers'],
    ['FIS', 'CST-2126', 3, 'LECTURE', 2, 'NO', 'A, B, C', 'A: Daw Mya; B: Daw Aye; C: Daw Mya'],
  ]);
  const parsed = parseV2ExcelWorkbook(wbBuf);
  assert.equal(parsed.errorRowCount, 0);
  assert.equal(parsed.rows[0].assignmentMode, 'SECTION_OWNERSHIP');
  assert.equal(parsed.rows[0].assignmentSource, 'EXCEL_EXPLICIT');
  assert.deepEqual(parsed.rows[0].lecturersBySection, {
    A: ['Daw Mya'],
    B: ['Daw Aye'],
    C: ['Daw Mya'],
  });

  // Real workbook: P-1101 applies Rule C (LECTURE -> Dr.Nway Yi Myint, PRACTICAL -> Daw Hla Ohmar)
  // AND CST-1154 (non-combined, 2 lecturers, 3 sections) applies Rule B (A -> Dr. Nang Kham Soe, B+C -> Daw Nilar Soe)!
  assert.ok(fs.existsSync(REAL_WORKBOOK_PATH));
  const realParsed = parseV2ExcelWorkbook(fs.readFileSync(REAL_WORKBOOK_PATH));
  assert.equal(realParsed.errorRowCount, 0);
  assert.equal(realParsed.totalGhostCellsSuppressed, 48);

  const p1101Lec = realParsed.aggregatedCmrs.find((a) => a.courseCode === 'P-1101' && a.meetingType === 'LECTURE');
  const p1101Prac = realParsed.aggregatedCmrs.find((a) => a.courseCode === 'P-1101' && a.meetingType === 'PRACTICAL');
  assert.equal(p1101Lec?.assignmentMode, 'COMPONENT_OWNERSHIP');
  assert.deepEqual(p1101Lec?.allLecturers, ['Dr.Nway Yi Myint']);
  assert.equal(p1101Prac?.assignmentMode, 'COMPONENT_OWNERSHIP');
  assert.deepEqual(p1101Prac?.allLecturers, ['Daw Hla Ohmar']);

  const cst1154 = realParsed.aggregatedCmrs.find((a) => a.courseCode === 'CST-1154' && a.meetingType === 'LAB');
  assert.equal(cst1154?.assignmentMode, 'AUTO_DISTRIBUTED');
  assert.deepEqual(cst1154?.lecturersBySection, {
    A: ['Dr. Nang Kham Soe'],
    B: ['Daw Nilar Soe'],
    C: ['Daw Nilar Soe'],
  });
});

// =========================================================================
// F. SECTION OWNERSHIP SOLVER ACCEPTANCE (Scenario 35 & 37)
// =========================================================================

test('P2.3-F35 & F37: Separate section ownership A/B/C (2 lecturers -> A=L1, B+C=L2) solves cleanly without multiplying periods or double-booking L2', () => {
  const auto = resolveSeparateSectionOwnership({
    sections: ['A', 'B', 'C'],
    periodsPerSection: 4,
    components: ['LECTURE', 'LAB'],
    unprefixedLecturers: [
      { staffId: 'st-1', staffName: 'Lecturer A' },
      { staffId: 'st-2', staffName: 'Lecturer B' },
    ],
  });
  assert.equal(auto.ok, true);

  const tas: V2TeachingAssignment[] = (['A', 'B', 'C'] as const).map((sec) => ({
    _id: `ta-${sec}`,
    courseId: 'course-CST-2126',
    courseCode: 'CST-2126',
    semesterId: 'sem-1',
    semesterNo: 1,
    sectionId: `sec-${sec}`,
    sectionName: sec,
    staffIds: auto.sectionOwners[sec].map((o) => o.staffId),
    staffNames: auto.sectionOwners[sec].map((o) => o.staffName),
    assignmentMode: auto.assignmentMode,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  }));

  const solved = solveTimetableV2({
    semesterId: 'sem-1',
    semesterNo: 1,
    cmrs: [
      makeCmr('cmr-2126-lec', 'CST-2126', 'LECTURE', 2, false),
      makeCmr('cmr-2126-lab', 'CST-2126', 'LAB', 2, false),
    ],
    combinedClasses: [],
    teachingAssignments: tas,
    rooms: TEST_ROOMS,
    sectionRooms: [],
    randomSeed: 314,
  });

  assert.equal(solved.ok, true);
  // 3 sections × (2p LEC + 2p LAB) = 12 periods total across A/B/C (4p per section, NEVER multiplied!)
  for (const sec of ['A', 'B', 'C']) {
    const secPeriods = solved.sessions
      .filter((s) => s.sectionNames.includes(sec))
      .reduce((sum, s) => sum + s.periodsPerSession, 0);
    assert.equal(secPeriods, 4);
  }
  // Lecturer B owns B+C (8 periods) and must NEVER be double-booked!
  const st2Slots = new Set<string>();
  let st2TotalPeriods = 0;
  for (const s of solved.sessions.filter((x) => x.staffIds.includes('st-2'))) {
    for (let p = s.startPeriodNo; p <= s.endPeriodNo; p++) {
      const k = `${s.dayOfWeek}|${p}`;
      assert.ok(!st2Slots.has(k), `Lecturer B double-booked at ${k}`);
      st2Slots.add(k);
      st2TotalPeriods++;
    }
  }
  assert.equal(st2TotalPeriods, 8);
});
