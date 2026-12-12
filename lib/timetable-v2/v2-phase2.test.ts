import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as XLSX from 'xlsx-js-style';
import {
  defaultRoomTypeForMeetingType,
  enumerateValidDistributions,
  formatDurationsPattern,
  resolveCmrDistribution,
  selectSeededUnitDistributions,
} from './cmr-distribution.ts';
import {
  normalizeV2MeetingType,
  parseV2ExcelWorkbook,
} from './excel-import.ts';
import { solveTimetableV2 } from './solver.ts';
import type {
  V2CourseMeetingRequirement,
  V2RoomRef,
  V2SectionRoomRef,
  V2TeachingAssignment,
} from './types.ts';

function makeWorkbookBuffer(
  rows: unknown[][],
  merges: Array<{ s: { r: number; c: number }; e: { r: number; c: number } }> = [],
): Buffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  if (merges.length > 0) ws['!merges'] = merges;
  XLSX.utils.book_append_sheet(wb, ws, 'Curriculum Import');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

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

test('IMPORT A & PERIOD CALC: Legacy PPS/SPW format calculates exact totals (1x3=3, 2x2=4, 1x1=1, 2x1=2)', () => {
  const buf = makeWorkbookBuffer([
    ['Department', 'Course Code', 'Semester', 'Meeting Type', 'Periods Per Session', 'Sessions Per Week', 'Combined', 'Sections', 'Lecturers'],
    ['DNL', 'M-1101', 1, 'LECTURE', 1, 3, 'YES', 'A, B, C', 'Lecturer A + Lecturer B'],
    ['FC', 'CST-1141', 1, 'LECTURE', 2, 2, 'YES', 'A, B, C', 'Lecturer C'],
    ['FCS', 'CST-3112', 5, 'LECTURE', 1, 1, 'YES', 'A, B, CT', 'Lecturer D'],
    ['FIS', 'CS-3124', 5, 'LAB', 1, 2, 'NO', 'A, B', 'Lecturer E'],
  ]);
  const res = parseV2ExcelWorkbook(buf);
  assert.equal(res.detectedFormat, 'LEGACY_PPS_SPW');
  assert.equal(res.errorRowCount, 0);
  assert.equal(res.validRowCount, 4);
  assert.equal(res.rows[0].calculatedTotalPeriods, 3);
  assert.equal(res.rows[1].calculatedTotalPeriods, 4);
  assert.equal(res.rows[2].calculatedTotalPeriods, 1);
  assert.equal(res.rows[3].calculatedTotalPeriods, 2);
  // CS-3124 LAB total=2 must become 1x2p (NOT 2x1p!)
  const cs3124 = res.aggregatedCmrs.find((c) => c.courseCode === 'CS-3124');
  assert.ok(cs3124);
  assert.deepEqual(cs3124.resolvedDistribution, [{ sessionsPerWeek: 1, periodsPerSession: 2 }]);
  // Multiple lecturers do NOT multiply weekly periods
  const m1101 = res.aggregatedCmrs.find((c) => c.courseCode === 'M-1101');
  assert.ok(m1101);
  assert.equal(m1101.totalWeeklyPeriods, 3);
  assert.deepEqual(m1101.allLecturers, ['Lecturer A', 'Lecturer B']);
});

test('IMPORT B: Total-periods-only format works without PPS/SPW columns', () => {
  const buf = makeWorkbookBuffer([
    ['Department', 'Course Code', 'Semester', 'Meeting Type', 'Total Weekly Periods', 'Combined', 'Sections', 'Lecturers'],
    ['FCS', 'CST-3112', 5, 'LECTURE', 4, 'YES', 'A, B, C', 'Daw Nay Zin Oo + Daw Myint Zu Mhwe'],
    ['FIS', 'CS-3124', 5, 'LAB', 4, 'NO', 'A, B', 'Daw Yu Yu Wai'],
  ]);
  const res = parseV2ExcelWorkbook(buf);
  assert.equal(res.detectedFormat, 'TOTAL_PERIODS_ONLY');
  assert.equal(res.errorRowCount, 0);
  assert.equal(res.aggregatedCmrs.length, 2);
  assert.equal(res.aggregatedCmrs[0].totalWeeklyPeriods, 4);
  assert.equal(res.aggregatedCmrs[1].totalWeeklyPeriods, 4);
});

test('IMPORT C, D, E, F, G, H: Continuation rows, blank separators, aggregation, whitespace, and PRATICAL normalization', () => {
  const buf = makeWorkbookBuffer([
    ['Department', 'Course Code', 'Semester', 'Meeting Type', 'Periods Per Session', 'Sessions Per Week', 'Combined', 'Sections', 'Lecturers'],
    ['DNS', 'P-1101', 1, 'LECTURE', 2, 1, 'YES', 'A, B,  C', ' Dr.Nway Yi Myint  + Daw Hla Ohmar '],
    ['', '', '', 'PRATICAL', 2, 1, '', '', ''],
    ['DNL', 'M-1101', 1, 'LECTURE', 1, 3, 'NO', 'A, B', 'Daw Mya'],
    ['', '', '', 'LECTURE', 2, 1, '', '', ''],
    ['', '', '', '', '', '', '', '', ''],
    ['', '', '', 'LAB', 2, 1, '', '', ''], // Ambiguous continuation right after blank separator!
  ]);
  const res = parseV2ExcelWorkbook(buf);
  assert.equal(normalizeV2MeetingType('PRATICAL'), 'PRACTICAL');
  assert.equal(res.blankSeparatorCount, 1);
  assert.equal(res.continuationRowCount, 3);
  // P-1101: LECTURE (2p, combined) + PRACTICAL (2p, NOT combined)
  const pLec = res.aggregatedCmrs.find((c) => c.courseCode === 'P-1101' && c.meetingType === 'LECTURE');
  const pPrac = res.aggregatedCmrs.find((c) => c.courseCode === 'P-1101' && c.meetingType === 'PRACTICAL');
  assert.ok(pLec && pPrac);
  assert.equal(pLec.totalWeeklyPeriods, 2);
  assert.equal(pLec.combined, true);
  assert.equal(pPrac.totalWeeklyPeriods, 2);
  assert.equal(pPrac.combined, false); // PRACTICAL must NOT inherit combined=YES
  assert.deepEqual(pLec.applicableSections, ['A', 'B', 'C']);
  // M-1101: 3 + 2 = 5 aggregated weekly periods
  const m1101 = res.aggregatedCmrs.find((c) => c.courseCode === 'M-1101');
  assert.ok(m1101);
  assert.equal(m1101.totalWeeklyPeriods, 5);
  // Ambiguous continuation row after blank separator must be flagged as ERROR
  assert.ok(res.errors.some((e) => e.code === 'AMBIGUOUS_CONTINUATION_ROW'));
});

test('IMPORT J & LAB RULE: Conflicting combined-class imports and odd LAB totals are rejected', () => {
  const buf = makeWorkbookBuffer([
    ['Department', 'Course Code', 'Semester', 'Meeting Type', 'Total Weekly Periods', 'Combined', 'Sections', 'Lecturers'],
    ['FCS', 'CS-3124', 5, 'LAB', 3, 'NO', 'A', 'Daw Yu Yu Wai'], // Odd LAB total -> ODD_LAB_TOTAL
    ['FCS', 'CST-3112', 5, 'LECTURE', 4, 'YES', 'A, B', 'Lecturer A'],
    ['FCS', 'CST-3112', 5, 'LECTURE', 2, 'NO', 'A', 'Lecturer A'], // Conflicting total for participating section A
    ['FIS', 'CS-3125', 5, 'LAB', 2, 'YES', 'A, B', 'Lecturer B'], // Combined LAB -> forbidden
  ]);
  const res = parseV2ExcelWorkbook(buf);
  assert.ok(res.errors.some((e) => e.code === 'ODD_LAB_TOTAL'));
  assert.ok(res.errors.some((e) => e.code === 'CONFLICTING_COMBINED_TOTALS'));
  assert.ok(res.errors.some((e) => e.code === 'COMBINED_NON_LECTURE_FORBIDDEN'));
});

test('DISTRIBUTION TESTS: Valid patterns for totals 1..5 and seeded 70-75% 2p soft preference', () => {
  assert.deepEqual(enumerateValidDistributions('LECTURE', 1), [[1]]);
  assert.deepEqual(enumerateValidDistributions('LECTURE', 2), [[2], [1, 1]]);
  assert.deepEqual(enumerateValidDistributions('LECTURE', 3), [[2, 1], [1, 1, 1]]);
  assert.deepEqual(enumerateValidDistributions('LECTURE', 4), [[2, 2], [2, 1, 1], [1, 1, 1, 1]]);
  assert.deepEqual(enumerateValidDistributions('LECTURE', 5), [[2, 2, 1], [2, 1, 1, 1], [1, 1, 1, 1, 1]]);
  assert.deepEqual(enumerateValidDistributions('LAB', 2), [[2]]);
  assert.deepEqual(enumerateValidDistributions('LAB', 4), [[2, 2]]);
  assert.deepEqual(enumerateValidDistributions('LAB', 3), []);

  // Soft 70-75% 2p preference across 12 flexible 4p lecture units
  const units = Array.from({ length: 12 }, (_, i) => ({
    unitKey: `u-${i}`,
    meetingType: 'LECTURE' as const,
    totalWeeklyPeriods: 4,
    flexible: true,
  }));
  const selA = selectSeededUnitDistributions(units, 12345);
  const selA2 = selectSeededUnitDistributions(units, 12345);
  assert.equal(selA.twoPeriodRatio, selA2.twoPeriodRatio); // Reproducible for same seed
  assert.ok(selA.twoPeriodRatio >= 0.55 && selA.twoPeriodRatio <= 0.85);
});

test('SECTION & SOLVER TESTS: Section-specific CMRs (A/B/C different distributions & totals) solve with 0 clashes', () => {
  const now = '2026-11-28T00:00:00.000Z';
  const makeSecCmr = (secId: string, secName: string, total: number, pps: number | null, flex: boolean): V2CourseMeetingRequirement => {
    const dist = resolveCmrDistribution({ meetingType: 'LECTURE', totalWeeklyPeriods: total, periodsPerSession: pps });
    assert.equal(dist.ok, true);
    return {
      _id: `cmr-${secId}`,
      courseId: 'c-x',
      courseCode: 'CS-3999',
      courseName: 'Course X',
      semesterId: 'sem-5',
      semesterNo: 5,
      sectionId: secId,
      sectionName: secName,
      meetingType: 'LECTURE',
      totalWeeklyPeriods: total,
      weeklySessionFrequency: dist.effectiveSessionsPerWeek,
      periodsPerSession: pps,
      resolvedDistribution: dist.distribution,
      distributionSource: pps ? 'MANUAL' : 'AUTO',
      flexibleDistribution: flex,
      combinedEligible: false,
      roomTypeRequirement: defaultRoomTypeForMeetingType('LECTURE'),
      createdAt: now,
      updatedAt: now,
    };
  };

  const cmrs: V2CourseMeetingRequirement[] = [
    makeSecCmr('sec-A', 'A', 4, 2, false), // Locked 2+2
    makeSecCmr('sec-B', 'B', 3, null, true), // Flexible 3p (2+1 or 1+1+1)
    makeSecCmr('sec-C', 'C', 4, null, true), // Flexible 4p
  ];
  const tas: V2TeachingAssignment[] = [
    { _id: 'ta-a', courseId: 'c-x', courseCode: 'CS-3999', semesterId: 'sem-5', semesterNo: 5, sectionId: 'sec-A', sectionName: 'A', staffIds: ['st-1'], staffNames: ['L1'], createdAt: now, updatedAt: now },
    { _id: 'ta-b', courseId: 'c-x', courseCode: 'CS-3999', semesterId: 'sem-5', semesterNo: 5, sectionId: 'sec-B', sectionName: 'B', staffIds: ['st-2'], staffNames: ['L2'], createdAt: now, updatedAt: now },
    { _id: 'ta-c', courseId: 'c-x', courseCode: 'CS-3999', semesterId: 'sem-5', semesterNo: 5, sectionId: 'sec-C', sectionName: 'C', staffIds: ['st-3'], staffNames: ['L3'], createdAt: now, updatedAt: now },
  ];

  const res = solveTimetableV2({
    semesterId: 'sem-5',
    semesterNo: 5,
    cmrs,
    combinedClasses: [],
    teachingAssignments: tas,
    rooms: TEST_ROOMS,
    sectionRooms: TEST_SECTION_ROOMS,
    randomSeed: 999,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.validationReport.ok, true);
  const periodsFor = (sec: string) =>
    res.sessions.filter((s) => s.sectionIds.includes(sec)).reduce((sum, s) => sum + (s.endPeriodNo - s.startPeriodNo + 1), 0);
  assert.equal(periodsFor('sec-A'), 4);
  assert.equal(periodsFor('sec-B'), 3);
  assert.equal(periodsFor('sec-C'), 4);
  assert.equal(
    formatDurationsPattern(res.sessions.filter((s) => s.sectionIds.includes('sec-A')).map((s) => s.periodsPerSession)),
    '2+2',
  );
});

test('REAL EXCEL ACCEPTANCE: D:\\Download\\uniconnect-curriculum-template-all-departments-my (2).xlsx parses cleanly with full diagnostics', () => {
  const realPath = 'D:\\Download\\uniconnect-curriculum-template-all-departments-my (2).xlsx';
  assert.equal(fs.existsSync(realPath), true, 'Expected real user Excel workbook on disk');
  const buf = fs.readFileSync(realPath);
  const res = parseV2ExcelWorkbook(buf);

  assert.equal(res.sheetName, 'Curriculum Import');
  assert.equal(res.detectedFormat, 'LEGACY_PPS_SPW');
  assert.equal(res.totalSheetRows, 44);
  assert.equal(res.blankSeparatorCount, 0);
  assert.equal(res.mergedPaddingCount, 4); // Full-row merged visual padding: Rows 11, 13, 15, 20
  assert.equal(res.continuationRowCount, 14); // All 14 true merged continuation rows (incl. rescued R17, R28, R32, R34, R40, R42)
  assert.equal(res.validRowCount, 40);
  assert.equal(res.errorRowCount, 0);
  assert.equal(res.totalGhostCellsSuppressed, 48);

  // Verify specific real courses
  const p1101Prac = res.aggregatedCmrs.find((c) => c.courseCode === 'P-1101' && c.meetingType === 'PRACTICAL');
  assert.ok(p1101Prac, 'P-1101 PRATICAL must normalize to PRACTICAL');
  assert.equal(p1101Prac.totalWeeklyPeriods, 2);
  assert.equal(p1101Prac.combined, false);

  const e1101 = res.aggregatedCmrs.find((c) => c.courseCode === 'E-1101' && c.meetingType === 'LECTURE');
  assert.ok(e1101);
  assert.equal(e1101.totalWeeklyPeriods, 4); // 1x2 + 2x1 = 4

  const cst3141 = res.aggregatedCmrs.find((c) => c.courseCode === 'CST-3141' && c.meetingType === 'LECTURE');
  assert.ok(cst3141);
  assert.equal(cst3141.totalWeeklyPeriods, 4); // merged continuation LECTURE: 1x2 + 2x1 = 4

  const cs3124 = res.aggregatedCmrs.find((c) => c.courseCode === 'CS-3124' && c.meetingType === 'LAB');
  assert.ok(cs3124);
  assert.equal(cs3124.totalWeeklyPeriods, 2);
  assert.deepEqual(cs3124.resolvedDistribution, [{ sessionsPerWeek: 1, periodsPerSession: 2 }]);
});
