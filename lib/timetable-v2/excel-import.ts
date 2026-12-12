import * as XLSX from 'xlsx-js-style';
import {
  defaultRoomTypeForMeetingType,
  resolveCmrDistribution,
} from './cmr-distribution';
import {
  projectWorksheetLogicalRows,
  type LogicalCell,
  type LogicalCellSource,
} from './excel-merge-projection';
import {
  isConfirmedPhysicsCourse,
  parseExplicitLecturerCell,
  resolveSeparateSectionOwnership,
} from './teaching-assignment-rules';
import type {
  V2AssignmentMode,
  V2AssignmentSource,
  V2MeetingType,
  V2RoomType,
  V2SessionSlice,
} from './types';

export type V2ImportFormat = 'LEGACY_PPS_SPW' | 'TOTAL_PERIODS_ONLY';

export interface V2ExcelImportRowPreview {
  rowNumber: number;
  isBlankSeparator: boolean;
  isMergedPadding?: boolean;
  isContinuation: boolean;
  department: string;
  courseCode: string;
  courseCellAddress?: string;
  semesterNo: number | null;
  meetingTypeRaw: string;
  meetingType: V2MeetingType | null;
  sectionScope: string[];
  combined: boolean;
  assignedLecturersRaw: string;
  /** sectionName -> normalized lecturer names (or '*' -> lecturer names for all sections) */
  lecturersBySection: Record<string, string[]>;
  /** Phase 2.3: formal assignment mode & source */
  assignmentMode?: V2AssignmentMode;
  assignmentSource?: V2AssignmentSource;
  sourcePps: number | null;
  sourceSpw: number | null;
  calculatedTotalPeriods: number | null;
  importFormat: V2ImportFormat;
  status: 'VALID' | 'ERROR' | 'SKIPPED_BLANK';
  errors: Array<{ code: string; message: string }>;
  warnings: string[];
  suppressedGhostCount?: number;
  suppressedGhosts?: Array<{
    address: string;
    anchorAddress: string;
    colIndex: number;
    ghostValue: string;
    anchorValue: string;
  }>;
  cellSources?: Partial<Record<string, LogicalCellSource>>;
}

export interface V2AggregatedCmrPreview {
  key: string;
  department: string;
  courseCode: string;
  semesterNo: number;
  /** null = applies to all listed sections; string = section-specific CMR */
  sectionName: string | null;
  applicableSections: string[];
  meetingType: V2MeetingType;
  totalWeeklyPeriods: number;
  resolvedDistribution: V2SessionSlice[];
  roomTypeRequirement: V2RoomType;
  combined: boolean;
  lecturersBySection: Record<string, string[]>;
  allLecturers: string[];
  /** Phase 2.3: formal assignment mode & provenance */
  assignmentMode?: V2AssignmentMode;
  assignmentSource?: V2AssignmentSource;
  sourceRows: number[];
  sourcePps: number | null;
  sourceSpw: number | null;
  importFormat: V2ImportFormat;
  status: 'VALID' | 'ERROR';
  errors: Array<{ code: string; message: string }>;
}

export interface V2ExcelImportParseResult {
  sheetName: string;
  detectedFormat: V2ImportFormat;
  totalSheetRows: number;
  validRowCount: number;
  errorRowCount: number;
  blankSeparatorCount: number;
  mergedPaddingCount: number;
  continuationRowCount: number;
  totalGhostCellsSuppressed: number;
  projectionMs: number;
  parseMs: number;
  rows: V2ExcelImportRowPreview[];
  aggregatedCmrs: V2AggregatedCmrPreview[];
  errors: Array<{ rowNumber: number; code: string; message: string }>;
  warnings: string[];
}

function normalizeWhitespace(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\u00a0/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function normalizeHeaderKey(raw: unknown): string {
  return normalizeWhitespace(raw)
    .toLowerCase()
    .replace(/[\s/_()\-]+/g, '');
}

type ColRole =
  | 'department'
  | 'courseCode'
  | 'semester'
  | 'meetingType'
  | 'pps'
  | 'spw'
  | 'totalPeriods'
  | 'combined'
  | 'sections'
  | 'lecturers';

function matchHeaderRole(header: string): ColRole | null {
  const h = normalizeHeaderKey(header);
  if (!h) return null;
  if (h.includes('department') || h.includes('faculty') || h.includes('unit') || h.includes('ဌာန')) {
    return 'department';
  }
  if (h.includes('coursecode') || h === 'course' || h.includes('ဘာသာရပ်')) {
    return 'courseCode';
  }
  if (h.includes('semester') || h === 'sem' || h.includes('academicyear') || h.includes('စာသင်နှစ်')) {
    return 'semester';
  }
  if (h.includes('meetingtype') || h === 'type' || h.includes('အမျိုးအစား')) {
    return 'meetingType';
  }
  if (
    h.includes('totalweeklyperiods') ||
    h.includes('totalperiods') ||
    h.includes('weeklyperiods') ||
    h.includes('စုစုပေါင်းစာသင်ချိန်')
  ) {
    return 'totalPeriods';
  }
  if (
    h.includes('periodspersession') ||
    h.includes('periodpersession') ||
    h === 'pps' ||
    h.includes('တစ်ကြိမ်စာသင်ချိန်')
  ) {
    return 'pps';
  }
  if (
    h.includes('sessionsperweek') ||
    h.includes('sessionperweek') ||
    h === 'spw' ||
    h.includes('တစ်ပတ်အကြိမ်')
  ) {
    return 'spw';
  }
  if (h.includes('combined') || h.includes('combine') || h.includes('ပေါင်းသင်')) {
    return 'combined';
  }
  if (h.includes('section') || h.includes('အတန်းခွဲ')) {
    return 'sections';
  }
  if (h.includes('lecturer') || h.includes('teacher') || h.includes('staff') || h.includes('ဆရာ')) {
    return 'lecturers';
  }
  return null;
}

/**
 * Normalize meeting type spelling including common typo PRATICAL -> PRACTICAL
 * and bilingual English/Burmese values.
 */
export function normalizeV2MeetingType(raw: string): V2MeetingType | null {
  const v = normalizeWhitespace(raw).toUpperCase();
  if (!v) return null;
  if (v === 'LECTURE' || v === 'LEC' || v === 'L' || v === 'စာသင်') return 'LECTURE';
  if (v === 'LAB' || v === 'LABORATORY' || v === 'လက်တွေ့') return 'LAB';
  if (v === 'PRACTICAL' || v === 'PRATICAL' || v === 'PRAC' || v === 'PRACTICAL LAB') {
    return 'PRACTICAL';
  }
  if (v === 'LISTENING' || v === 'LISTEN' || v === 'LANGUAGE LAB') return 'LISTENING';
  return null;
}

function parseCombinedFlag(raw: string): boolean | null {
  const v = normalizeWhitespace(raw).toUpperCase();
  if (!v) return null;
  if (v === 'YES' || v === 'Y' || v === 'TRUE' || v === '1' || v === 'ဟုတ်') return true;
  if (v === 'NO' || v === 'N' || v === 'FALSE' || v === '0' || v === 'မဟုတ်') return false;
  return null;
}

function parseSemesterNo(raw: string): number | null {
  const m = normalizeWhitespace(raw).match(/\d+/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isInteger(n) && n >= 1 && n <= 10 ? n : null;
}

export function parseNormalizedSections(raw: string): string[] {
  const cleaned = normalizeWhitespace(raw);
  if (!cleaned) return [];
  const parts = cleaned
    .split(/[,+/&]+/)
    .map((s) => s.replace(/^section\s*/i, '').trim().toUpperCase())
    .filter(Boolean);
  return [...new Set(parts)];
}

/**
 * Parse lecturer cell supporting:
 * 1. Single lecturer: "Daw Thiri Win"
 * 2. Multiple lecturers separated by +: "Daw Yoon Ei Ei Kyaw +Daw Pan Ei Zin"
 * 3. Per-section mapping: "A: Daw Mya; B: Daw Aye; B: Daw Mya; C: Daw Mya"
 */
export function parseLecturersCell(
  raw: string,
  sections: readonly string[],
): Record<string, string[]> {
  const cleaned = normalizeWhitespace(raw);
  if (!cleaned) return {};

  const out: Record<string, string[]> = {};
  const addName = (key: string, name: string) => {
    const n = normalizeWhitespace(name);
    if (!n) return;
    const list = out[key] ?? [];
    if (!list.includes(n)) list.push(n);
    out[key] = list;
  };

  if (cleaned.includes(':')) {
    const entries = cleaned.split(/[;\n]+/).map((e) => e.trim()).filter(Boolean);
    for (const entry of entries) {
      const idx = entry.indexOf(':');
      if (idx === -1) continue;
      const secKey = entry.slice(0, idx).replace(/^section\s*/i, '').trim().toUpperCase();
      const val = entry.slice(idx + 1).trim();
      for (const name of val.split(/\s*\+\s*/)) {
        addName(secKey, name);
      }
    }
    return out;
  }

  const names = cleaned.split(/\s*\+\s*/).map((n) => normalizeWhitespace(n)).filter(Boolean);
  if (sections.length === 0) {
    for (const n of names) addName('*', n);
  } else {
    for (const sec of sections) {
      for (const n of names) addName(sec, n);
    }
  }
  return out;
}

function parsePositiveInt(raw: unknown): number | null {
  const s = normalizeWhitespace(raw);
  if (!s) return null;
  const n = Number(s);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

/**
 * Parse a V2 Curriculum Excel workbook supporting:
 * - Phase 2.2 Merge-Aware Logical Row Projection (anchor authoritative, covered ghost values suppressed)
 * - Format A (Legacy PPS/SPW) -> calculates totalWeeklyPeriods = PPS * SPW (import input only)
 * - Format B (Total Weekly Periods Only) -> PPS & SPW absent
 * - Continuation rows (merged or blank courseCode) with safe blank-separator reset
 * - PRATICAL -> PRACTICAL normalization & whitespace normalization
 * - Multi-lecturer preservation WITHOUT multiplying weekly periods
 * - Odd LAB total rejection under current Phase 2 LAB rule (2 consecutive periods only)
 * - Combined Class conflict & non-LECTURE combined rejection
 */
export function parseV2ExcelWorkbook(buffer: ArrayBuffer | Buffer): V2ExcelImportParseResult {
  const tParseStart = performance.now();
  const wb = XLSX.read(buffer, { type: Buffer.isBuffer(buffer) ? 'buffer' : 'array' });
  const sheetName = wb.SheetNames[0] ?? 'Sheet1';
  const ws = wb.Sheets[sheetName];
  if (!ws) {
    return {
      sheetName,
      detectedFormat: 'LEGACY_PPS_SPW',
      totalSheetRows: 0,
      validRowCount: 0,
      errorRowCount: 1,
      blankSeparatorCount: 0,
      mergedPaddingCount: 0,
      continuationRowCount: 0,
      totalGhostCellsSuppressed: 0,
      projectionMs: 0,
      parseMs: Number((performance.now() - tParseStart).toFixed(2)),
      rows: [],
      aggregatedCmrs: [],
      errors: [{ rowNumber: 1, code: 'EMPTY_WORKBOOK', message: 'Workbook contains no worksheet' }],
      warnings: [],
    };
  }

  const projection = projectWorksheetLogicalRows(ws, sheetName);
  if (projection.rows.length < 2) {
    return {
      sheetName,
      detectedFormat: 'LEGACY_PPS_SPW',
      totalSheetRows: projection.rows.length,
      validRowCount: 0,
      errorRowCount: 1,
      blankSeparatorCount: 0,
      mergedPaddingCount: 0,
      continuationRowCount: 0,
      totalGhostCellsSuppressed: projection.totalGhostCellsSuppressed,
      projectionMs: projection.projectionMs,
      parseMs: Number((performance.now() - tParseStart).toFixed(2)),
      rows: [],
      aggregatedCmrs: [],
      errors: [{ rowNumber: 1, code: 'NO_DATA_ROWS', message: 'Worksheet must have a header row and at least one data row' }],
      warnings: [],
    };
  }

  const headerCells = projection.rows[0]?.cells ?? [];
  const colIdx = new Map<ColRole, number>();
  headerCells.forEach((cell, idx) => {
    const role = matchHeaderRole(cell.effectiveValue);
    if (role && !colIdx.has(role)) colIdx.set(role, idx);
  });

  const hasTotalCol = colIdx.has('totalPeriods');
  const hasPpsSpw = colIdx.has('pps') && colIdx.has('spw');
  const detectedFormat: V2ImportFormat =
    hasTotalCol && !hasPpsSpw ? 'TOTAL_PERIODS_ONLY' : 'LEGACY_PPS_SPW';

  const mappedCols = [...colIdx.values()];
  const getLogicalCell = (cells: readonly LogicalCell[], role: ColRole): LogicalCell | null => {
    const idx = colIdx.get(role);
    return idx === undefined ? null : (cells[idx] ?? null);
  };

  interface PrevCourseCtx {
    department: string;
    courseCode: string;
    semesterNo: number | null;
    sections: string[];
    combined: boolean;
    lecturersRaw: string;
    lecturersBySection: Record<string, string[]>;
    meetingType: V2MeetingType | null;
  }

  let prevCtx: PrevCourseCtx | null = null;
  const rows: V2ExcelImportRowPreview[] = [];
  const allErrors: Array<{ rowNumber: number; code: string; message: string }> = [];
  const allWarnings: string[] = [];
  let blankSeparatorCount = 0;
  let mergedPaddingCount = 0;
  let continuationRowCount = 0;

  for (let r = 1; r < projection.rows.length; r++) {
    const projRow = projection.rows[r];
    const excelRowNum = projRow.excelRowNumber;
    const cells = projRow.cells;

    // 1. Full-row visual merge padding: EVERY mapped column is MERGED_INHERITED (e.g. tall 2-row merged blocks
    //    such as Rows 11, 13, 15, 20). Never double-count periods, never expose hidden ghost XML, and do NOT
    //    treat as a blank separator.
    const isFullRowMergedPadding =
      mappedCols.length > 0 &&
      mappedCols.every((c) => cells[c]?.source === 'MERGED_INHERITED');
    if (isFullRowMergedPadding) {
      mergedPaddingCount++;
      rows.push({
        rowNumber: excelRowNum,
        isBlankSeparator: false,
        isMergedPadding: true,
        isContinuation: false,
        department: '',
        courseCode: '',
        semesterNo: null,
        meetingTypeRaw: '',
        meetingType: null,
        sectionScope: [],
        combined: false,
        assignedLecturersRaw: '',
        lecturersBySection: {},
        sourcePps: null,
        sourceSpw: null,
        calculatedTotalPeriods: null,
        importFormat: detectedFormat,
        status: 'SKIPPED_BLANK',
        errors: [],
        warnings:
          projRow.suppressedGhostCount > 0
            ? [`Suppressed ${projRow.suppressedGhostCount} hidden ghost cell(s) under full-row merge`]
            : [],
        suppressedGhostCount: projRow.suppressedGhostCount,
        suppressedGhosts: projRow.suppressedGhosts,
      });
      continue;
    }

    // 2. True blank separator row: EVERY mapped column is unmerged BLANK. Reset continuation context!
    const isBlank =
      mappedCols.length === 0 ||
      mappedCols.every((c) => !cells[c] || cells[c].source === 'BLANK');
    if (isBlank) {
      prevCtx = null; // Reset continuation context across blank separator!
      blankSeparatorCount++;
      rows.push({
        rowNumber: excelRowNum,
        isBlankSeparator: true,
        isMergedPadding: false,
        isContinuation: false,
        department: '',
        courseCode: '',
        semesterNo: null,
        meetingTypeRaw: '',
        meetingType: null,
        sectionScope: [],
        combined: false,
        assignedLecturersRaw: '',
        lecturersBySection: {},
        sourcePps: null,
        sourceSpw: null,
        calculatedTotalPeriods: null,
        importFormat: detectedFormat,
        status: 'SKIPPED_BLANK',
        errors: [],
        warnings: [],
        suppressedGhostCount: 0,
        suppressedGhosts: [],
      });
      continue;
    }

    const rowErrors: Array<{ code: string; message: string }> = [];
    const rowWarnings: string[] = [];

    const deptCell = getLogicalCell(cells, 'department');
    const courseCell = getLogicalCell(cells, 'courseCode');
    const semCell = getLogicalCell(cells, 'semester');
    const mtCell = getLogicalCell(cells, 'meetingType');
    const ppsCell = getLogicalCell(cells, 'pps');
    const spwCell = getLogicalCell(cells, 'spw');
    const totalCell = getLogicalCell(cells, 'totalPeriods');
    const combCell = getLogicalCell(cells, 'combined');
    const secCell = getLogicalCell(cells, 'sections');
    const lectCell = getLogicalCell(cells, 'lecturers');

    const cellSources: Partial<Record<string, LogicalCellSource>> = {
      department: deptCell?.source,
      courseCode: courseCell?.source,
      semester: semCell?.source,
      meetingType: mtCell?.source,
      pps: ppsCell?.source,
      spw: spwCell?.source,
      totalPeriods: totalCell?.source,
      combined: combCell?.source,
      sections: secCell?.source,
      lecturers: lectCell?.source,
    };

    const rawDept = deptCell?.effectiveValue ?? '';
    const rawCourse = courseCell?.effectiveValue ?? '';
    const rawSem = semCell?.effectiveValue ?? '';
    const rawMt = mtCell?.effectiveValue ?? '';
    const rawPps = ppsCell?.effectiveValue ?? '';
    const rawSpw = spwCell?.effectiveValue ?? '';
    const rawTotal = totalCell?.effectiveValue ?? '';
    const rawCombined = combCell?.effectiveValue ?? '';
    const rawSections = secCell?.effectiveValue ?? '';
    const rawLecturers = lectCell?.effectiveValue ?? '';

    // A row is a continuation row if its courseCode cell is either:
    // (a) vertically merged from an anchor above (MERGED_INHERITED), OR
    // (b) an unmerged BLANK cell (for non-merged continuation spreadsheets).
    const isMergedContinuation = courseCell?.source === 'MERGED_INHERITED';
    const isBlankCourseContinuation = !courseCell || courseCell.source === 'BLANK';
    const isContinuation = isMergedContinuation || isBlankCourseContinuation;

    let department = rawDept;
    let courseCode = rawCourse.toUpperCase();
    let semesterNo = parseSemesterNo(rawSem);
    let sections = parseNormalizedSections(rawSections);
    let lecturersRaw = rawLecturers;
    let combinedParsed = parseCombinedFlag(rawCombined);
    const meetingType = normalizeV2MeetingType(rawMt);

    if (rawMt && rawMt.toUpperCase() === 'PRATICAL') {
      rowWarnings.push('Normalized meeting type "PRATICAL" → "PRACTICAL"');
    }

    if (isContinuation) {
      continuationRowCount++;
      if (isBlankCourseContinuation && !prevCtx) {
        rowErrors.push({
          code: 'AMBIGUOUS_CONTINUATION_ROW',
          message: `Row ${excelRowNum} has blank Course Code with no valid preceding course (blank separator or start of sheet)`,
        });
      } else if (prevCtx) {
        // Fill only fields that are truly BLANK (MERGED_INHERITED fields already hold anchor effectiveValue)
        if (!department) department = prevCtx.department;
        if (!courseCode) courseCode = prevCtx.courseCode;
        if (semesterNo === null) semesterNo = prevCtx.semesterNo;
        if (sections.length === 0) sections = [...prevCtx.sections];
        if (!lecturersRaw) lecturersRaw = prevCtx.lecturersRaw;

        // Inherit combined flag ONLY for LECTURE when blank; NEVER for LAB/PRACTICAL/LISTENING
        if (combinedParsed === null) {
          combinedParsed = meetingType === 'LECTURE' ? prevCtx.combined : false;
        }
      }
    }

    // If combined cell was MERGED_INHERITED from a YES LECTURE anchor onto a non-LECTURE continuation row
    // (e.g. P-1101 Row 6 PRATICAL where G5:G6 is merged with Row 5 YES), never treat non-LECTURE as combined.
    // Explicit YES written directly on a non-LECTURE row is STILL rejected below.
    const combinedExplicitlySet =
      combCell?.source === 'EXPLICIT' || combCell?.source === 'MERGED_ANCHOR';
    if (
      meetingType &&
      meetingType !== 'LECTURE' &&
      !combinedExplicitlySet &&
      combinedParsed === true
    ) {
      combinedParsed = false;
    }

    const combined: boolean = Boolean(combinedParsed);

    if (!courseCode && !isContinuation) {
      rowErrors.push({ code: 'MISSING_COURSE', message: 'Course Code is required' });
    }
    if (semesterNo === null) {
      rowErrors.push({ code: 'MISSING_SEMESTER', message: `Semester is missing or invalid for ${courseCode || 'row'}` });
    }
    if (!meetingType) {
      rowErrors.push({
        code: rawMt ? 'INVALID_MEETING_TYPE' : 'MISSING_MEETING_TYPE',
        message: rawMt
          ? `Invalid Meeting Type "${rawMt}" (expected LECTURE, LAB, PRACTICAL, or LISTENING)`
          : `Meeting Type is missing for ${courseCode || 'row'}`,
      });
    }

    // Combined Class is strictly LECTURE only
    if (combined && meetingType && meetingType !== 'LECTURE') {
      rowErrors.push({
        code: 'COMBINED_NON_LECTURE_FORBIDDEN',
        message: `${courseCode} (${meetingType}) cannot be Combined — only LECTURE may be combined`,
      });
    }

    // Calculate totalWeeklyPeriods from Format B (totalPeriods) or Format A (PPS * SPW)
    const pps = parsePositiveInt(rawPps);
    const spw = parsePositiveInt(rawSpw);
    const explicitTotal = parsePositiveInt(rawTotal);

    let calculatedTotal: number | null = null;
    let rowFormat: V2ImportFormat = detectedFormat;

    if (explicitTotal !== null) {
      calculatedTotal = explicitTotal;
      rowFormat = 'TOTAL_PERIODS_ONLY';
    } else if (pps !== null && spw !== null) {
      calculatedTotal = pps * spw;
      rowFormat = 'LEGACY_PPS_SPW';
    } else if (rawTotal) {
      rowErrors.push({ code: 'INVALID_TOTAL_PERIODS', message: `Invalid Total Weekly Periods "${rawTotal}"` });
    } else if (rawPps || rawSpw) {
      rowErrors.push({ code: 'INVALID_PPS_SPW', message: `Invalid Periods Per Session ("${rawPps}") or Sessions Per Week ("${rawSpw}")` });
    } else {
      rowErrors.push({ code: 'MISSING_PERIODS', message: `Missing weekly periods (neither Total Weekly Periods nor PPS/SPW provided) for ${courseCode}` });
    }

    if (sections.length === 0) {
      rowErrors.push({ code: 'MISSING_SECTIONS', message: `No sections specified for ${courseCode}` });
    }

    // Phase 2.3: Formal Teaching Assignment Rules (Rules A, B, C, D)
    const parsedLect = parseExplicitLecturerCell(lecturersRaw, sections);
    let lecturersBySection: Record<string, string[]> = {};
    let assignmentMode: V2AssignmentMode = combined ? 'COMBINED_CO_TEACHING' : 'AUTO_DISTRIBUTED';
    let assignmentSource: V2AssignmentSource = parsedLect.isExplicitSectionMapped
      ? 'EXCEL_EXPLICIT'
      : 'EXCEL_AUTO';

    if (parsedLect.isExplicitSectionMapped) {
      // Rule D: Explicit section mappings ALWAYS take precedence — never overwritten by auto distribution
      lecturersBySection = parsedLect.explicitBySection;
      assignmentMode = 'SECTION_OWNERSHIP';
      assignmentSource = 'EXCEL_EXPLICIT';
      for (const iss of parsedLect.issues) {
        rowErrors.push({ code: iss.code, message: iss.message });
      }
    } else if (parsedLect.unprefixedLecturers.length === 0) {
      rowErrors.push({ code: 'MISSING_LECTURER', message: `No lecturer specified for ${courseCode}` });
    } else if (isConfirmedPhysicsCourse(null, courseCode) && (meetingType === 'LECTURE' || meetingType === 'PRACTICAL')) {
      // Rule C: Physics Lecture / Practical component ownership
      const unpref = parsedLect.unprefixedLecturers;
      assignmentMode = 'COMPONENT_OWNERSHIP';
      assignmentSource = 'EXCEL_AUTO';
      if (unpref.length === 1) {
        for (const sec of sections) lecturersBySection[sec] = [unpref[0]];
      } else if (unpref.length === 2) {
        const compLecturer = meetingType === 'LECTURE' ? unpref[0] : unpref[1];
        for (const sec of sections) lecturersBySection[sec] = [compLecturer];
      } else {
        rowErrors.push({
          code: 'MANUAL_REVIEW_REQUIRED',
          message: `Physics (${courseCode}) has ${unpref.length} lecturers without explicit LECTURE/PRACTICAL mapping; manual review required`,
        });
      }
    } else if (combined) {
      // Rule A: Combined class co-teaching — all lecturers co-teach the shared combined class
      assignmentMode = 'COMBINED_CO_TEACHING';
      assignmentSource = 'EXCEL_AUTO';
      if (sections.length === 0) {
        lecturersBySection['*'] = [...parsedLect.unprefixedLecturers];
      } else {
        for (const sec of sections) lecturersBySection[sec] = [...parsedLect.unprefixedLecturers];
      }
    } else {
      // Rule B: Non-combined separate section ownership (deterministic auto-distribution)
      const secRes = resolveSeparateSectionOwnership({
        sections,
        periodsPerSection: calculatedTotal ?? 1,
        components: meetingType ? [meetingType] : ['LECTURE'],
        unprefixedLecturers: parsedLect.unprefixedLecturers.map((name) => ({
          staffId: '',
          staffName: name,
        })),
        source: 'EXCEL_AUTO',
      });
      assignmentMode = secRes.assignmentMode;
      assignmentSource = secRes.source;
      for (const [sec, owners] of Object.entries(secRes.sectionOwners)) {
        lecturersBySection[sec] = owners.map((o) => o.staffName);
      }
      for (const iss of secRes.issues) {
        if (iss.code !== 'NO_SECTIONS' && iss.code !== 'INVALID_PERIODS') {
          rowErrors.push({ code: iss.code, message: iss.message });
        }
      }
    }

    const previewRow: V2ExcelImportRowPreview = {
      rowNumber: excelRowNum,
      isBlankSeparator: false,
      isMergedPadding: false,
      isContinuation,
      department,
      courseCode,
      courseCellAddress: courseCell?.address,
      semesterNo,
      meetingTypeRaw:
        mtCell?.source === 'MERGED_INHERITED' && meetingType
          ? `${meetingType} (merged)`
          : rawMt,
      meetingType,
      sectionScope: sections,
      combined,
      assignedLecturersRaw: lecturersRaw,
      lecturersBySection,
      assignmentMode,
      assignmentSource,
      sourcePps: pps,
      sourceSpw: spw,
      calculatedTotalPeriods: calculatedTotal,
      importFormat: rowFormat,
      status: rowErrors.length === 0 ? 'VALID' : 'ERROR',
      errors: rowErrors,
      warnings: rowWarnings,
      suppressedGhostCount: projRow.suppressedGhostCount,
      suppressedGhosts: projRow.suppressedGhosts,
      cellSources,
    };

    rows.push(previewRow);
    for (const err of rowErrors) {
      allErrors.push({ rowNumber: excelRowNum, ...err });
    }
    for (const w of rowWarnings) {
      allWarnings.push(`Row ${excelRowNum}: ${w}`);
    }

    // Update continuation context whenever we saw a primary (non-continuation) row with a courseCode
    if (!isContinuation && courseCode) {
      prevCtx = {
        department,
        courseCode,
        semesterNo,
        sections,
        combined,
        lecturersRaw,
        lecturersBySection,
        meetingType,
      };
    }
  }

  // Aggregate valid rows by (courseCode, semesterNo, sectionScopeKey, meetingType)
  const aggMap = new Map<string, V2AggregatedCmrPreview>();

  for (const row of rows) {
    if (row.status !== 'VALID' || !row.meetingType || !row.semesterNo || !row.calculatedTotalPeriods) {
      continue;
    }
    const sortedSections = [...row.sectionScope].sort();
    const isSingleSectionOverride = sortedSections.length === 1;
    const scopeKey = sortedSections.join('+');
    const key = `${row.courseCode}|${row.semesterNo}|${scopeKey}|${row.meetingType}`;

    const existing = aggMap.get(key);
    if (existing) {
      // Check conflicting combined status on same aggregated LECTURE key
      if (existing.combined !== row.combined) {
        const err = {
          code: 'CONFLICTING_COMBINED_CLASS',
          message: `Conflicting Combined status for ${row.courseCode} Sem ${row.semesterNo} (${scopeKey}) across rows ${existing.sourceRows.join(', ')} and ${row.rowNumber}`,
        };
        existing.errors.push(err);
        existing.status = 'ERROR';
        allErrors.push({ rowNumber: row.rowNumber, ...err });
      }
      existing.totalWeeklyPeriods += row.calculatedTotalPeriods;
      existing.sourceRows.push(row.rowNumber);
      // Merge lecturers without multiplying weekly periods
      for (const [sec, names] of Object.entries(row.lecturersBySection)) {
        const list = existing.lecturersBySection[sec] ?? [];
        for (const n of names) {
          if (!list.includes(n)) list.push(n);
          if (!existing.allLecturers.includes(n)) existing.allLecturers.push(n);
        }
        existing.lecturersBySection[sec] = list;
      }
    } else {
      const allLecturers: string[] = [];
      const lecturersBySection: Record<string, string[]> = {};
      for (const [sec, names] of Object.entries(row.lecturersBySection)) {
        lecturersBySection[sec] = [...names];
        for (const n of names) {
          if (!allLecturers.includes(n)) allLecturers.push(n);
        }
      }
      aggMap.set(key, {
        key,
        department: row.department,
        courseCode: row.courseCode,
        semesterNo: row.semesterNo,
        sectionName: isSingleSectionOverride ? sortedSections[0] : null,
        applicableSections: sortedSections,
        meetingType: row.meetingType,
        totalWeeklyPeriods: row.calculatedTotalPeriods,
        resolvedDistribution: [],
        roomTypeRequirement: defaultRoomTypeForMeetingType(row.meetingType),
        combined: row.combined,
        lecturersBySection,
        allLecturers,
        assignmentMode: row.assignmentMode,
        assignmentSource: row.assignmentSource,
        sourceRows: [row.rowNumber],
        sourcePps: row.sourcePps,
        sourceSpw: row.sourceSpw,
        importFormat: row.importFormat,
        status: 'VALID',
        errors: [],
      });
    }
  }

  // Finalize distribution & validate aggregated CMRs (including Phase 2 Odd LAB Total rule & Combined consistency)
  const aggregatedCmrs = [...aggMap.values()];
  for (const agg of aggregatedCmrs) {
    const dist = resolveCmrDistribution({
      courseCode: agg.courseCode,
      meetingType: agg.meetingType,
      totalWeeklyPeriods: agg.totalWeeklyPeriods,
    });
    if (!dist.ok) {
      const err = { code: dist.code ?? 'INVALID_DISTRIBUTION', message: dist.message };
      agg.errors.push(err);
      agg.status = 'ERROR';
      allErrors.push({ rowNumber: agg.sourceRows[0], ...err });
    } else {
      agg.resolvedDistribution = dist.distribution;
    }
  }

  // Check conflicting weekly totals for Combined LECTURE when section-specific rows overlap combined participating sections
  for (const agg of aggregatedCmrs) {
    if (!agg.combined || agg.meetingType !== 'LECTURE') continue;
    const conflicting = aggregatedCmrs.filter(
      (other) =>
        other.key !== agg.key &&
        other.courseCode === agg.courseCode &&
        other.semesterNo === agg.semesterNo &&
        other.meetingType === 'LECTURE' &&
        other.applicableSections.some((sec) => agg.applicableSections.includes(sec)) &&
        other.totalWeeklyPeriods !== agg.totalWeeklyPeriods,
    );
    if (conflicting.length > 0) {
      const err = {
        code: 'CONFLICTING_COMBINED_TOTALS',
        message: `Combined LECTURE ${agg.courseCode} Sem ${agg.semesterNo} has conflicting weekly totals across participating sections (${agg.totalWeeklyPeriods}p vs ${conflicting[0].totalWeeklyPeriods}p)`,
      };
      agg.errors.push(err);
      agg.status = 'ERROR';
      allErrors.push({ rowNumber: agg.sourceRows[0], ...err });
    }
  }

  const validRowCount = rows.filter((r) => r.status === 'VALID').length;
  const errorRowCount = rows.filter((r) => r.status === 'ERROR').length;

  return {
    sheetName,
    detectedFormat,
    totalSheetRows: projection.rows.length - 1,
    validRowCount,
    errorRowCount,
    blankSeparatorCount,
    mergedPaddingCount,
    continuationRowCount,
    totalGhostCellsSuppressed: projection.totalGhostCellsSuppressed,
    projectionMs: projection.projectionMs,
    parseMs: Number((performance.now() - tParseStart).toFixed(2)),
    rows,
    aggregatedCmrs,
    errors: allErrors,
    warnings: allWarnings,
  };
}
