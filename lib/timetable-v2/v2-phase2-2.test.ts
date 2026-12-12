import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import * as XLSX from 'xlsx-js-style';
import { reconcileCatalogCourse, type CatalogCourseRef } from './catalog-reconciliation';
import { selectSeededUnitDistributions } from './cmr-distribution';
import { parseV2ExcelWorkbook } from './excel-import';
import { projectWorksheetLogicalRows } from './excel-merge-projection';
import {
  buildStaffDirectoryIndex,
  matchLecturerConservatively,
  normalizeLecturerName,
} from './lecturer-matching';
import { solveTimetableV2 } from './solver';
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

// =========================================================================
// A. EXCEL MERGE PROJECTION & PARSER TESTS
// =========================================================================

test('P2.2-A1: Merge projection preserves anchor, suppresses ghost covered cells, and retains explicit continuation values', () => {
  const ws = XLSX.utils.aoa_to_sheet([
    ['Department', 'Course Code', 'Semester', 'Meeting Type', 'Periods Per Session', 'Sessions Per Week', 'Combined', 'Sections', 'Lecturer'],
    ['FIS', 'CS-3124', 5, 'LAB', 1, 2, 'NO', 'A, B', 'Daw Yu Yu Wai'],
    ['FIS', 'CST-2126', 3, 'LECTURE', 1, 2, 'NO', 'A, B, C, CT', 'A: U Zaw Min Tun'],
  ]);
  ws['!merges'] = [
    { s: { r: 1, c: 0 }, e: { r: 2, c: 0 } },
    { s: { r: 1, c: 1 }, e: { r: 2, c: 1 } },
    { s: { r: 1, c: 2 }, e: { r: 2, c: 2 } },
    { s: { r: 1, c: 6 }, e: { r: 2, c: 6 } },
    { s: { r: 1, c: 7 }, e: { r: 2, c: 7 } },
    { s: { r: 1, c: 8 }, e: { r: 2, c: 8 } },
  ];

  const proj = projectWorksheetLogicalRows(ws, 'Curriculum Import');
  assert.equal(proj.totalGhostCellsSuppressed, 6);
  const row3 = proj.rows[2];
  assert.equal(row3.excelRowNumber, 3);
  assert.equal(row3.cells[1].address, 'B3');
  assert.equal(row3.cells[1].anchorAddress, 'B2');
  assert.equal(row3.cells[1].source, 'MERGED_INHERITED');
  assert.equal(row3.cells[1].rawValue, 'CST-2126');
  assert.equal(row3.cells[1].effectiveValue, 'CS-3124');
  assert.equal(row3.cells[1].hadGhostValue, true);
  // Explicit continuation column D3 preserved
  assert.equal(row3.cells[3].source, 'EXPLICIT');
  assert.equal(row3.cells[3].effectiveValue, 'LECTURE');
});

test('P2.2-A2: Blank separator resets continuation context and prevents cross-separator inheritance', () => {
  const buf = makeWorkbookBuffer([
    ['Department', 'Course Code', 'Semester', 'Meeting Type', 'Periods Per Session', 'Sessions Per Week', 'Combined', 'Sections', 'Lecturer'],
    ['FIS', 'CST-2126', 3, 'LECTURE', 2, 1, 'NO', 'A, B, C', 'Daw Yu Yu Wai'],
    ['', '', '', '', '', '', '', '', ''],
    ['', '', '', 'LAB', 2, 1, '', '', ''],
  ]);
  const res = parseV2ExcelWorkbook(buf);
  assert.equal(res.blankSeparatorCount, 1);
  assert.equal(res.errorRowCount, 1);
  assert.equal(res.errors[0].rowNumber, 4);
  assert.equal(res.errors[0].code, 'AMBIGUOUS_CONTINUATION_ROW');
});

// =========================================================================
// B. REAL WORKBOOK — ALL 8 GHOST ROWS & CONTINUATION SEMANTICS
// =========================================================================

test('P2.2-B1: Real workbook suppresses all 8 ghost-cell rows, produces 0 parse errors, and zero phantom courses/sections/lecturers', () => {
  assert.ok(fs.existsSync(REAL_WORKBOOK_PATH), `Real workbook missing at ${REAL_WORKBOOK_PATH}`);
  const buf = fs.readFileSync(REAL_WORKBOOK_PATH);
  const res = parseV2ExcelWorkbook(buf);

  assert.equal(res.errorRowCount, 0, `Expected 0 parse errors, got: ${JSON.stringify(res.errors)}`);
  assert.equal(res.totalGhostCellsSuppressed, 48); // 8 ghost rows × 6 covered cols each
  assert.equal(res.mergedPaddingCount, 4); // Rows 11, 13, 15, 20

  // Zero phantom courses from hidden template XML
  const allCodes = new Set(res.aggregatedCmrs.map((a) => a.courseCode));
  for (const phantom of ['CST-1212', 'CST-1223', 'CST-1234', 'CST-2212', 'CST-2213']) {
    assert.ok(!allCodes.has(phantom), `Phantom course ${phantom} must NOT appear`);
  }

  // Zero Semester 2 or Semester 4 records
  for (const agg of res.aggregatedCmrs) {
    assert.ok([1, 3, 5].includes(agg.semesterNo), `Unexpected semester ${agg.semesterNo} for ${agg.courseCode}`);
  }

  // CASE 1: CST-2126 (Sem 3, A/B/C, NO, Daw Yu Yu Wai, LECTURE 2p + LAB 2p, NO CT, NO U Zaw Min Tun)
  const c2126 = res.aggregatedCmrs.filter((a) => a.courseCode === 'CST-2126');
  assert.equal(c2126.length, 2);
  const c2126Lec = c2126.find((a) => a.meetingType === 'LECTURE');
  const c2126Lab = c2126.find((a) => a.meetingType === 'LAB');
  assert.ok(c2126Lec && c2126Lab);
  assert.equal(c2126Lec.totalWeeklyPeriods, 2);
  assert.equal(c2126Lab.totalWeeklyPeriods, 2);
  assert.deepEqual(c2126Lec.applicableSections, ['A', 'B', 'C']);
  assert.deepEqual(c2126Lab.applicableSections, ['A', 'B', 'C']);
  assert.equal(c2126Lec.combined, false);
  assert.deepEqual(c2126Lec.allLecturers, ['Daw Yu Yu Wai']);

  // CASE 2: CST-3112 (Sem 5, A/B/CT, Combined YES, LECTURE 1+2 = 3p, NOT CST-2113)
  const c3112 = res.aggregatedCmrs.filter((a) => a.courseCode === 'CST-3112');
  assert.equal(c3112.length, 1);
  assert.equal(c3112[0].meetingType, 'LECTURE');
  assert.equal(c3112[0].totalWeeklyPeriods, 3);
  assert.equal(c3112[0].combined, true);
  assert.deepEqual(c3112[0].applicableSections, ['A', 'B', 'CT']);
  assert.deepEqual(c3112[0].sourceRows, [27, 28]);

  // CASE 3: All rescued continuation courses (previously stolen by ghost rows!)
  const findAgg = (code: string, mt: string) =>
    res.aggregatedCmrs.find((a) => a.courseCode === code && a.meetingType === mt);

  assert.equal(findAgg('E-1101', 'LECTURE')?.totalWeeklyPeriods, 4);
  assert.equal(findAgg('P-1101', 'LECTURE')?.totalWeeklyPeriods, 2);
  assert.equal(findAgg('P-1101', 'PRACTICAL')?.totalWeeklyPeriods, 2);
  assert.equal(findAgg('P-1101', 'PRACTICAL')?.combined, false);

  assert.equal(findAgg('CST-2112', 'LAB')?.totalWeeklyPeriods, 2);
  assert.equal(findAgg('CST-2112', 'LECTURE')?.totalWeeklyPeriods, 2);

  assert.equal(findAgg('CST-2135', 'LECTURE')?.totalWeeklyPeriods, 2);
  assert.equal(findAgg('CST-2135', 'LAB')?.totalWeeklyPeriods, 2);
  assert.ok(!findAgg('CST-2135', 'LECTURE')?.allLecturers.includes('U Aung Kyaw'));

  assert.equal(findAgg('CST-3141', 'LECTURE')?.totalWeeklyPeriods, 4);
  assert.equal(findAgg('CST-3113', 'LECTURE')?.totalWeeklyPeriods, 4);

  assert.equal(findAgg('CS-3124', 'LAB')?.totalWeeklyPeriods, 2);
  assert.equal(findAgg('CS-3124', 'LECTURE')?.totalWeeklyPeriods, 2);
  assert.deepEqual(findAgg('CS-3124', 'LECTURE')?.applicableSections, ['A', 'B']);

  assert.equal(findAgg('CS-3125', 'LAB')?.totalWeeklyPeriods, 2);
  assert.equal(findAgg('CS-3125', 'LECTURE')?.totalWeeklyPeriods, 2);
  assert.deepEqual(findAgg('CS-3125', 'LECTURE')?.applicableSections, ['A', 'B']);

  assert.equal(findAgg('CST-3136', 'LECTURE')?.totalWeeklyPeriods, 2);
  assert.equal(findAgg('CST-3136', 'LAB')?.totalWeeklyPeriods, 2);

  assert.equal(findAgg('CT-3135', 'LAB')?.totalWeeklyPeriods, 2);
  assert.equal(findAgg('CT-3135', 'LECTURE')?.totalWeeklyPeriods, 2);
  assert.equal(findAgg('CT-3135', 'LECTURE')?.sectionName, 'CT');

  assert.equal(findAgg('CT-3134', 'LAB')?.totalWeeklyPeriods, 2);
  assert.equal(findAgg('CT-3134', 'LECTURE')?.totalWeeklyPeriods, 2);
  assert.equal(findAgg('CT-3134', 'LECTURE')?.sectionName, 'CT');

  assert.equal(findAgg('CT-3137', 'LECTURE')?.totalWeeklyPeriods, 2);
  assert.equal(findAgg('CT-3137', 'LAB')?.totalWeeklyPeriods, 2);
});

// =========================================================================
// C. CATALOG RECONCILIATION TESTS
// =========================================================================

const SAMPLE_CATALOG: CatalogCourseRef[] = [
  { courseId: 'course-E-2101', courseCode: 'E-2101', courseName: 'English Proficiency III', semesterNo: 3, unitCode: 'DNL' },
  { courseId: 'course-CS-3157A', courseCode: 'CS-3157A', courseName: 'Web Programming (PHP)', semesterNo: 5, unitCode: 'ITSM' },
  { courseId: 'course-CS-3157B', courseCode: 'CS-3157B', courseName: 'Web Programming (C#)', semesterNo: 5, unitCode: 'ITSM' },
  { courseId: 'course-CST-2126', courseCode: 'CST-2126', courseName: 'Database Management System', semesterNo: 3, unitCode: 'FIS' },
];

test('P2.2-C1: CST-2101 is NOT silently mapped to E-2101; surfaces candidate and requires explicit admin mapping', () => {
  const unresolved = reconcileCatalogCourse({
    sourceCode: 'CST-2101',
    semesterNo: 3,
    sourceRows: [12],
    catalog: SAMPLE_CATALOG,
  });
  assert.equal(unresolved.status, 'UNRESOLVED');
  assert.equal(unresolved.code, 'UNRESOLVED_COURSE_CODE');
  assert.equal(unresolved.candidates.length, 1);
  assert.equal(unresolved.candidates[0].courseCode, 'E-2101');

  const mapped = reconcileCatalogCourse({
    sourceCode: 'CST-2101',
    semesterNo: 3,
    sourceRows: [12],
    catalog: SAMPLE_CATALOG,
    explicitMappings: { 'CST-2101': 'course-E-2101' },
  });
  assert.equal(mapped.status, 'EXPLICITLY_MAPPED');
  assert.equal(mapped.course.courseCode, 'E-2101');
  assert.equal(mapped.mappedFromSourceCode, 'CST-2101');
});

test('P2.2-C2: CS-3157 surfaces AMBIGUOUS_COURSE_CODE with both CS-3157A (PHP) and CS-3157B (C#) without auto-selecting', () => {
  const ambig = reconcileCatalogCourse({
    sourceCode: 'CS-3157',
    semesterNo: 5,
    sourceRows: [38],
    catalog: SAMPLE_CATALOG,
  });
  assert.equal(ambig.status, 'AMBIGUOUS_ELECTIVE');
  assert.equal(ambig.code, 'AMBIGUOUS_COURSE_CODE');
  assert.equal(ambig.candidates.length, 2);
  assert.deepEqual(
    ambig.candidates.map((c) => c.courseCode),
    ['CS-3157A', 'CS-3157B'],
  );

  const mappedA = reconcileCatalogCourse({
    sourceCode: 'CS-3157',
    semesterNo: 5,
    sourceRows: [38],
    catalog: SAMPLE_CATALOG,
    explicitMappings: { 'CS-3157': 'course-CS-3157A' },
  });
  assert.equal(mappedA.status, 'EXPLICITLY_MAPPED');
  assert.equal(mappedA.course.courseId, 'course-CS-3157A');
});

// =========================================================================
// D. CONSERVATIVE LECTURER MATCHING TESTS
// =========================================================================

test('P2.2-D1: Conservative lecturer normalization matches Dr.Nway Yi Myint without fuzzy-merging distinct staff', () => {
  assert.equal(normalizeLecturerName(' Dr.Nway  Yi   Myint '), 'dr. nway yi myint');
  assert.equal(normalizeLecturerName('Dr. Nway Yi Myint'), 'dr. nway yi myint');

  const idx = buildStaffDirectoryIndex([
    { _id: 'st-1', staffName: 'Dr. Nway Yi Myint', staffNo: 'ST001' },
    { _id: 'st-2', staffName: 'Daw Nway Nway Zaw Win', staffNo: 'ST002' },
    { _id: 'st-3', staffName: 'Daw Aye', staffNo: 'ST003' },
    { _id: 'st-4', staffName: 'Daw Aye Mya Mya Moe', staffNo: 'ST004' },
  ]);

  const hit = matchLecturerConservatively(' Dr.Nway Yi Myint ', idx);
  assert.equal(hit.status, 'MATCHED');
  assert.equal(hit.staff._id, 'st-1');

  // Distinct name "Daw Aye Mya" must NOT fuzzy-merge into "Daw Aye" or "Daw Aye Mya Mya Moe"!
  const noFuzzy = matchLecturerConservatively('Daw Aye Mya', idx);
  assert.equal(noFuzzy.status, 'UNMATCHED');

  // Ambiguous identical normalized staff records must return AMBIGUOUS
  const dupIdx = buildStaffDirectoryIndex([
    { _id: 'st-a', staffName: 'Dr. Nway Yi Myint', staffNo: 'ST010' },
    { _id: 'st-b', staffName: 'Dr.Nway Yi Myint', staffNo: 'ST011' },
  ]);
  const ambig = matchLecturerConservatively('Dr. Nway Yi Myint', dupIdx);
  assert.equal(ambig.status, 'AMBIGUOUS');
  assert.equal(ambig.candidates.length, 2);
});

// =========================================================================
// E. FLEXIBLE LECTURE DISTRIBUTION METRICS TESTS
// =========================================================================

test('P2.2-E1: Mandatory 2p LABs are excluded from flexible LECTURE denominator and do not distort LECTURE 2p ratio', () => {
  const units = [
    // 8 mandatory LAB units (16 sessions, all 2p)
    ...Array.from({ length: 8 }, (_, i) => ({
      unitKey: `lab-${i}`,
      meetingType: 'LAB' as const,
      totalWeeklyPeriods: 4,
      flexible: false,
    })),
    // 6 flexible LECTURE units (4p each)
    ...Array.from({ length: 6 }, (_, i) => ({
      unitKey: `lec-${i}`,
      meetingType: 'LECTURE' as const,
      totalWeeklyPeriods: 4,
      flexible: true,
    })),
  ];

  const sel = selectSeededUnitDistributions(units, 42);
  assert.equal(sel.mandatoryLabSessions, 16);
  assert.equal(sel.mandatoryLabTwoPeriodSessions, 16);
  assert.equal(sel.mandatoryLabTwoPeriodRatio, 1);

  // Flexible LECTURE ratio must be independently steered toward ~70–75% (not crushed to <50% by LABs!)
  assert.ok(sel.flexibleLectureSessions > 0);
  assert.ok(
    sel.flexibleLectureTwoPeriodRatio >= 0.6 && sel.flexibleLectureTwoPeriodRatio <= 0.85,
    `Expected flexible LECTURE ratio near 70-75%, got ${(sel.flexibleLectureTwoPeriodRatio * 100).toFixed(1)}%`,
  );
  // Overall sessions = LAB + flexible LECTURE
  assert.equal(sel.totalSessions, sel.mandatoryLabSessions + sel.flexibleLectureSessions);
});

// =========================================================================
// F. SOLVER FAILURE CLASSIFICATION & DIAGNOSTICS TESTS
// =========================================================================

const TEST_ROOMS: V2RoomRef[] = [
  { _id: 'r-th1', roomNumber: 'TH-1', roomType: 'THEATRE', building: 'MAIN', capacity: 200, isActive: true },
  { _id: 'r-c1', roomNumber: 'MB-101', roomType: 'CLASS', building: 'MAIN', capacity: 60, isActive: true },
  { _id: 'r-c2', roomNumber: 'MB-102', roomType: 'CLASS', building: 'MAIN', capacity: 60, isActive: true },
  { _id: 'r-l1', roomNumber: 'MB-L1', roomType: 'LAB', building: 'MAIN', capacity: 60, isActive: true },
];

function makeCmr(
  id: string,
  code: string,
  mt: 'LECTURE' | 'LAB',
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
        ? [{ sessionsPerWeek: Math.floor(total / 2), periodsPerSession: 2 }]
        : [{ sessionsPerWeek: Math.floor(total / 2), periodsPerSession: 2 }, ...(total % 2 ? [{ sessionsPerWeek: 1, periodsPerSession: 1 }] : [])],
    distributionSource: 'AUTO',
    flexibleDistribution: mt !== 'LAB',
    combinedEligible,
    roomTypeRequirement: mt === 'LAB' ? 'LAB' : 'CLASS',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
}

test('P2.2-F1: Solver proves 19p Combined + 12p same-course LAB = 31 > 30 as PROVEN_INFEASIBLE upfront', () => {
  const cmrs: V2CourseMeetingRequirement[] = [
    makeCmr('c1', 'M-1101', 'LECTURE', 3, true),
    makeCmr('c2', 'E-1101', 'LECTURE', 4, true),
    makeCmr('c3', 'P-1101', 'LECTURE', 2, true),
    makeCmr('c4', 'CST-1102', 'LECTURE', 4, true),
    makeCmr('c5', 'CST-1141', 'LECTURE', 4, true),
    makeCmr('c6', 'CST-1123', 'LECTURE', 2, true),
    makeCmr('c7', 'CST-1154', 'LAB', 4, false),
  ];
  const combinedClasses: V2CombinedClass[] = ['M-1101', 'E-1101', 'P-1101', 'CST-1102', 'CST-1141', 'CST-1123'].map(
    (code, i) => ({
      _id: `cc-${i}`,
      courseId: `course-${code}`,
      courseCode: code,
      semesterId: 'sem-1',
      semesterNo: 1,
      meetingType: 'LECTURE',
      sectionIds: ['sec-A', 'sec-B', 'sec-C'],
      sectionNames: ['A', 'B', 'C'],
      staffIds: [`st-${i}`],
      staffNames: [`Staff ${i}`],
      groupName: `${code} (A+B+C)`,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    }),
  );
  const tas: V2TeachingAssignment[] = ['A', 'B', 'C'].map((s) => ({
    _id: `ta-${s}`,
    courseId: 'course-CST-1154',
    courseCode: 'CST-1154',
    semesterId: 'sem-1',
    semesterNo: 1,
    sectionId: `sec-${s}`,
    sectionName: s,
    staffIds: ['st-lab'],
    staffNames: ['Lab Staff'],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  }));

  const res = solveTimetableV2({
    semesterId: 'sem-1',
    semesterNo: 1,
    cmrs,
    combinedClasses,
    teachingAssignments: tas,
    rooms: TEST_ROOMS,
    sectionRooms: [],
    randomSeed: 123,
  });

  assert.equal(res.ok, false);
  assert.equal(res.outcome, 'PROVEN_INFEASIBLE');
  assert.equal(res.diagnostics.contradictionProven, true);
  assert.equal(res.diagnostics.searchBudgetExhausted, false);
  assert.match(res.diagnostics.proofSummary ?? '', /31 > 30/);
});

test('P2.2-F2: Solver distinguishes SEARCH_EXHAUSTED from PROVEN_INFEASIBLE when node budget is exceeded', () => {
  const cmrs = [
    makeCmr('c1', 'C1', 'LECTURE', 4),
    makeCmr('c2', 'C2', 'LECTURE', 4),
    makeCmr('c3', 'C3', 'LECTURE', 4),
  ];
  const tas: V2TeachingAssignment[] = ['C1', 'C2', 'C3'].map((code, i) => ({
    _id: `ta-${i}`,
    courseId: `course-${code}`,
    courseCode: code,
    semesterId: 'sem-1',
    semesterNo: 1,
    sectionId: 'sec-A',
    sectionName: 'A',
    staffIds: [`st-${i}`],
    staffNames: [`Staff ${i}`],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  }));

  const res = solveTimetableV2({
    semesterId: 'sem-1',
    semesterNo: 1,
    cmrs,
    combinedClasses: [],
    teachingAssignments: tas,
    rooms: TEST_ROOMS,
    sectionRooms: [],
    randomSeed: 7,
    maxAttempts: 2,
    maxNodesPerAttempt: 2, // Artificially tiny node budget to force SEARCH_EXHAUSTED
  });

  assert.equal(res.ok, false);
  assert.equal(res.outcome, 'SEARCH_EXHAUSTED');
  assert.equal(res.diagnostics.searchBudgetExhausted, true);
  assert.equal(res.diagnostics.contradictionProven, false);
});

test('P2.2-F3: Solver classifies INVALID_INPUT, ACADEMIC_REVIEW_REQUIRED, and SUCCESS accurately', () => {
  // INVALID_INPUT (no CMRs)
  const invalidRes = solveTimetableV2({
    semesterId: 'sem-1',
    semesterNo: 1,
    cmrs: [],
    combinedClasses: [],
    teachingAssignments: [],
    rooms: TEST_ROOMS,
    sectionRooms: [],
  });
  assert.equal(invalidRes.ok, false);
  assert.equal(invalidRes.outcome, 'INVALID_INPUT');

  // ACADEMIC_REVIEW_REQUIRED (odd LAB total = 3p)
  const oddLabRes = solveTimetableV2({
    semesterId: 'sem-1',
    semesterNo: 1,
    cmrs: [makeCmr('c-odd', 'ODD-LAB', 'LAB', 3)],
    combinedClasses: [],
    teachingAssignments: [
      {
        _id: 'ta-odd',
        courseId: 'course-ODD-LAB',
        courseCode: 'ODD-LAB',
        semesterId: 'sem-1',
        semesterNo: 1,
        sectionId: 'sec-A',
        sectionName: 'A',
        staffIds: ['st-1'],
        staffNames: ['Staff 1'],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ],
    rooms: TEST_ROOMS,
    sectionRooms: [],
  });
  assert.equal(oddLabRes.ok, false);
  assert.equal(oddLabRes.outcome, 'ACADEMIC_REVIEW_REQUIRED');

  // SUCCESS
  const okRes = solveTimetableV2({
    semesterId: 'sem-1',
    semesterNo: 1,
    cmrs: [makeCmr('c-ok', 'OK-101', 'LECTURE', 4)],
    combinedClasses: [],
    teachingAssignments: [
      {
        _id: 'ta-ok',
        courseId: 'course-OK-101',
        courseCode: 'OK-101',
        semesterId: 'sem-1',
        semesterNo: 1,
        sectionId: 'sec-A',
        sectionName: 'A',
        staffIds: ['st-1'],
        staffNames: ['Staff 1'],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ],
    rooms: TEST_ROOMS,
    sectionRooms: [],
    randomSeed: 99,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.outcome, 'SUCCESS');
  assert.equal(okRes.diagnostics.outcome, 'SUCCESS');
});
