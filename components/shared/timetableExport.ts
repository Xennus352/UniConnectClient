// ============================================================================
// components/shared/timetableExport.ts
//
// Builds the Excel (.xlsx) model of the published timetable.
//
// The module is split in two halves:
//
//   1. PURE — `buildTimetableExportModel()` turns published schedules into
//      sheet models (rows, cell roles, merges, column widths). It imports NO
//      spreadsheet library, so it can be unit-tested and reused anywhere.
//
//   2. WRITER — `buildTimetableWorkbook()` converts those models into a real
//      workbook. The spreadsheet library is *injected* by the caller, which
//      lazy-loads it (≈1 MB) only when the user actually clicks "Export".
//
// The grid geometry comes from `components/shared/timetableGrid.ts`, the same
// module the on-screen admin timetable renders, so the exported workbook is
// guaranteed to mirror the screen.
// ============================================================================

import {
  buildGridDays,
  periodGridColumn,
  summarizeCourses,
  TIMETABLE_DAY_NAMES,
  TIMETABLE_GRID_COLUMNS,
  TIMETABLE_LUNCH_COLUMN,
  TIMETABLE_PERIOD_HEADERS,
  type TimetableCohort,
} from '@/components/shared/timetableGrid';
import { formatAcademicYear } from '@/lib/academic-year';
import {
  buildSheetPreview,
  buildWorkbook,
  createSheet,
  exportFileName,
  safeSheetName,
  setCell,
  setHeight,
  setMergedCell,
  setWidths,
  toSheetModel,
  type ExportCellRole,
  type ExportMerge,
  type ExportSheetModel,
  type PreviewCell,
  type SheetPreview,
  type XlsxModule,
} from '@/components/shared/excelExport';

export type {
  ExportCellRole,
  ExportMerge,
  ExportSheetModel,
  PreviewCell,
  SheetPreview,
  XlsxModule,
};
export { buildSheetPreview, safeSheetName };

// ---------------------------------------------------------------------------
// Export context
// ---------------------------------------------------------------------------

export interface TimetableExportContext {
  /** Academic term id, e.g. "term-midterm-2026-2027". */
  termId: string;
  /** Human readable term, e.g. "AY 2026–2027 — Midterm Exam". */
  termLabel: string;
  /** Academic year, e.g. "2026-2027". */
  academicYear: string | number;
  /** Description of what is exported, e.g. "All sections" / "Semester 1 · Section A". */
  scopeLabel: string;
  /** ISO timestamp of the export. */
  exportedAt: string;
  /** Wall-clock label of every period (P1..P6). */
  periodLabels: readonly string[];
  /** Wall-clock label of the lunch break. */
  lunchLabel: string;
}

export interface TimetableExportModel {
  context: TimetableExportContext;
  summary: ExportSheetModel;
  cohorts: Array<{ name: string; model: ExportSheetModel }>;
  /** One combined schedule table: day x period rows, one column per cohort. */
  master: ExportSheetModel;
}

/** The sheets of the workbook, in the order they appear in the file. */
export const exportSheetEntries = (
  model: TimetableExportModel
): Array<{ name: string; model: ExportSheetModel }> => [
  { name: 'Summary', model: model.summary },
  ...model.cohorts,
  { name: 'Master Schedule', model: model.master },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export const cohortSheetName = (cohort: TimetableCohort): string =>
  safeSheetName(`S${cohort.semesterNo} - ${cohort.section}`, `Cohort ${cohort.semesterNo}`);

// ---------------------------------------------------------------------------
// Cohort sheet (one sheet per semester + section)
// ---------------------------------------------------------------------------

const buildCohortSheet = (
  cohort: TimetableCohort,
  context: TimetableExportContext
): ExportSheetModel => {
  const sheet = createSheet();
  const lastCol = TIMETABLE_GRID_COLUMNS - 1;
  const courseRows = cohort.items.filter((s) => s.scheduleType === 'COURSE');
  const fillerCount = cohort.items.length - courseRows.length;

  setMergedCell(
    sheet,
    0,
    0,
    lastCol,
    `Semester ${cohort.semesterNo} — Section ${cohort.section}`,
    'title'
  );
  setMergedCell(
    sheet,
    1,
    0,
    lastCol,
    `${context.termLabel} · ${courseRows.length} course session${courseRows.length === 1 ? '' : 's'}` +
      (fillerCount > 0 ? ` · ${fillerCount} LMS/Assignment reservation${fillerCount === 1 ? '' : 's'}` : ''),
    'subtitle'
  );

  // Header row: Day | P1 | P2 | P3 | LUNCH | P4 | P5 | P6
  setCell(sheet, 2, 0, 'Day', 'gridHeader');
  TIMETABLE_PERIOD_HEADERS.forEach((header, index) => {
    setCell(sheet, 2, index + 1, header, 'gridHeader');
  });
  // Second header row: the wall-clock time of every period (lunch included).
  setCell(sheet, 3, 0, '', 'gridTime');
  for (let i = 0; i < context.periodLabels.length; i += 1) {
    const column = periodGridColumn(i + 1);
    setCell(sheet, 3, column, context.periodLabels[i] ?? '', 'gridTime');
  }
  setCell(sheet, 3, TIMETABLE_LUNCH_COLUMN, context.lunchLabel, 'gridTime');

  const days = buildGridDays(cohort.items);
  days.forEach((day, dayIndex) => {
    const row = 4 + dayIndex;
    setCell(sheet, row, 0, day.name, 'day');

    // The LUNCH column is a structural divider: no period may occupy it.
    setCell(sheet, row, TIMETABLE_LUNCH_COLUMN, '', 'empty');

    for (const segment of day.segments) {
      const fromCol = periodGridColumn(segment.from);
      const toCol = periodGridColumn(segment.to);
      const lines = [
        segment.courseCodes.join(' / '),
        segment.label,
        segment.roomCaption,
      ];
      if (segment.sectionsLabel) lines.push(segment.sectionsLabel);
      setMergedCell(
        sheet,
        row,
        fromCol,
        toCol,
        lines.join('\n'),
        segment.isLab ? 'lab' : 'course'
      );
    }

    for (let period = 1; period <= 6; period += 1) {
      if (day.covered.has(period)) continue;
      const column = periodGridColumn(period);
      const fillers = day.fillersByPeriod.get(period) ?? [];
      if (fillers.length === 0) {
        setCell(sheet, row, column, '', 'empty');
        continue;
      }
      const label = fillers
        .map((f) => `${f.scheduleType === 'ASSIGNMENT' ? 'Assignment' : 'LMS'}\nReserved`)
        .join('\n\n');
      setCell(sheet, row, column, label, 'filler');
    }
  });

  // Course information (mirrors the on-screen "Course Information" panel).
  const courses = summarizeCourses(cohort.items);
  const infoTitleRow = 4 + days.length + 1;
  setMergedCell(sheet, infoTitleRow, 0, 4, 'Course Information', 'sectionTitle');
  const infoHeaderRow = infoTitleRow + 1;
  ['Course Code', 'Course Name', 'Lecturer(s)', 'Room', 'Sessions'].forEach((header, index) => {
    setCell(sheet, infoHeaderRow, index, header, 'tableHeader');
  });
  courses.forEach((course, index) => {
    const row = infoHeaderRow + 1 + index;
    setCell(sheet, row, 0, course.code, 'tableCell');
    setCell(sheet, row, 1, course.name, 'tableCell');
    setCell(sheet, row, 2, course.staff.join(', ') || '—', 'tableCell');
    setCell(sheet, row, 3, course.rooms.join(' / ') || 'Room not assigned', 'tableCell');
    setCell(sheet, row, 4, String(course.sessions), 'tableCell');
  });

  setWidths(sheet, [18, 26, 26, 26, 18, 26, 26, 26]);
  setHeight(sheet, 0, 26);
  setHeight(sheet, 1, 18);
  setHeight(sheet, 2, 20);
  setHeight(sheet, 3, 16);
  for (let i = 0; i < days.length; i += 1) setHeight(sheet, 4 + i, 72);
  setHeight(sheet, infoTitleRow, 20);
  setHeight(sheet, infoHeaderRow, 18);

  return toSheetModel(sheet);
};

// ---------------------------------------------------------------------------
// Summary sheet
// ---------------------------------------------------------------------------

interface RosterEntry {
  code: string;
  name: string;
  staff: Set<string>;
  sessions: number;
  cohorts: Set<string>;
}

const buildSummarySheet = (
  cohorts: TimetableCohort[],
  context: TimetableExportContext
): ExportSheetModel => {
  const sheet = createSheet();
  setMergedCell(sheet, 0, 0, 5, 'Published Timetable Export', 'title');

  const courseSessions = cohorts.reduce(
    (sum, c) => sum + c.items.filter((s) => s.scheduleType === 'COURSE').length,
    0
  );
  const reservations = cohorts.reduce(
    (sum, c) => sum + c.items.filter((s) => s.scheduleType !== 'COURSE').length,
    0
  );

  const meta: Array<[string, string]> = [
    ['Term', context.termLabel],
    ['Term ID', context.termId],
    ['Academic Year', formatAcademicYear(context.academicYear)],
    ['Scope', context.scopeLabel],
    ['Exported At', context.exportedAt],
    ['Cohorts', String(cohorts.length)],
    ['Course Sessions', String(courseSessions)],
    ['LMS / Assignment', String(reservations)],
  ];
  meta.forEach(([label, value], index) => {
    const row = 1 + index;
    setCell(sheet, row, 0, label, 'metaLabel');
    setMergedCell(sheet, row, 1, 5, value, 'metaValue');
  });

  const tableHeaderRow = meta.length + 2;
  ['Semester', 'Section', 'Course Sessions', 'LMS / Assignment', 'Total', 'Courses'].forEach(
    (header, index) => setCell(sheet, tableHeaderRow, index, header, 'tableHeader')
  );
  cohorts.forEach((cohort, index) => {
    const row = tableHeaderRow + 1 + index;
    const courses = cohort.items.filter((s) => s.scheduleType === 'COURSE');
    const fillers = cohort.items.length - courses.length;
    setCell(sheet, row, 0, String(cohort.semesterNo), 'tableCell');
    setCell(sheet, row, 1, cohort.section, 'tableCell');
    setCell(sheet, row, 2, String(courses.length), 'tableCell');
    setCell(sheet, row, 3, String(fillers), 'tableCell');
    setCell(sheet, row, 4, String(cohort.items.length), 'tableCell');
    setCell(sheet, row, 5, String(new Set(courses.map((s) => s.courseCode).filter(Boolean)).size), 'tableCell');
  });

  // Course roster across every exported cohort.
  const roster = new Map<string, RosterEntry>();
  for (const cohort of cohorts) {
    for (const course of summarizeCourses(cohort.items)) {
      const entry = roster.get(course.code) ?? {
        code: course.code,
        name: course.name,
        staff: new Set<string>(),
        sessions: 0,
        cohorts: new Set<string>(),
      };
      for (const n of course.staff) entry.staff.add(n);
      entry.sessions += course.sessions;
      entry.cohorts.add(`S${cohort.semesterNo} ${cohort.section}`);
      roster.set(course.code, entry);
    }
  }
  const rosterTitleRow = tableHeaderRow + cohorts.length + 2;
  setMergedCell(sheet, rosterTitleRow, 0, 4, 'Course Roster', 'sectionTitle');
  const rosterHeaderRow = rosterTitleRow + 1;
  ['Course Code', 'Course Name', 'Lecturer(s)', 'Sessions', 'Cohorts'].forEach((header, index) => {
    setCell(sheet, rosterHeaderRow, index, header, 'tableHeader');
  });
  [...roster.values()]
    .sort((a, b) => a.code.localeCompare(b.code))
    .forEach((entry, index) => {
      const row = rosterHeaderRow + 1 + index;
      setCell(sheet, row, 0, entry.code, 'tableCell');
      setCell(sheet, row, 1, entry.name, 'tableCell');
      setCell(sheet, row, 2, [...entry.staff].join(', ') || '—', 'tableCell');
      setCell(sheet, row, 3, String(entry.sessions), 'tableCell');
      setCell(sheet, row, 4, [...entry.cohorts].sort().join(', '), 'tableCell');
    });

  setWidths(sheet, [22, 30, 30, 20, 18, 14]);
  setHeight(sheet, 0, 28);
  setHeight(sheet, tableHeaderRow, 18);
  setHeight(sheet, rosterTitleRow, 20);
  setHeight(sheet, rosterHeaderRow, 18);

  return toSheetModel(sheet);
};

// ---------------------------------------------------------------------------
// Master schedule sheet
//
// One schedule table for the whole export: rows are Day x Period (the same
// weekly grid the UI shows), one column per cohort. This is a timetable, not
// a flat list of sessions.
// ---------------------------------------------------------------------------

const buildMasterScheduleSheet = (
  cohorts: TimetableCohort[],
  context: TimetableExportContext
): ExportSheetModel => {
  const sheet = createSheet();
  const firstCohortCol = 3;
  const lastCol = firstCohortCol + cohorts.length - 1;

  setMergedCell(
    sheet,
    0,
    0,
    Math.max(lastCol, 2),
    'Master Schedule — all exported cohorts',
    'title'
  );
  setMergedCell(
    sheet,
    1,
    0,
    Math.max(lastCol, 2),
    `${context.termLabel} · ${context.scopeLabel}`,
    'subtitle'
  );

  setCell(sheet, 2, 0, 'Day', 'gridHeader');
  setCell(sheet, 2, 1, 'Period', 'gridHeader');
  setCell(sheet, 2, 2, 'Time', 'gridHeader');
  cohorts.forEach((cohort, index) => {
    setCell(sheet, 2, firstCohortCol + index, `Sem ${cohort.semesterNo} · ${cohort.section}`, 'gridHeader');
  });

  const gridDays = cohorts.map((cohort) => buildGridDays(cohort.items));

  for (let dayIndex = 0; dayIndex < 5; dayIndex += 1) {
    const firstRow = 3 + dayIndex * 6;
    const lastRow = firstRow + 5;
    const dayName = TIMETABLE_DAY_NAMES[dayIndex] ?? `Day ${dayIndex + 1}`;

    // The day label spans the six period rows of that day.
    setCell(sheet, firstRow, 0, dayName, 'day');
    for (let r = firstRow + 1; r <= lastRow; r += 1) setCell(sheet, r, 0, '', 'day');
    sheet.merges.push({ s: { r: firstRow, c: 0 }, e: { r: lastRow, c: 0 } });

    for (let period = 1; period <= 6; period += 1) {
      const row = firstRow + period - 1;
      setCell(sheet, row, 1, `P${period}`, 'gridTime');
      setCell(sheet, row, 2, context.periodLabels[period - 1] ?? '', 'gridTime');
    }

    cohorts.forEach((cohort, cohortIndex) => {
      const col = firstCohortCol + cohortIndex;
      const day = gridDays[cohortIndex][dayIndex];

      for (const segment of day.segments) {
        const fromRow = firstRow + segment.from - 1;
        const toRow = firstRow + segment.to - 1;
        const lines = [
          segment.courseCodes.join(' / '),
          segment.label,
          segment.roomCaption,
        ];
        if (segment.sectionsLabel) lines.push(segment.sectionsLabel);
        setCell(sheet, fromRow, col, lines.join('\n'), segment.isLab ? 'lab' : 'course');
        for (let r = fromRow + 1; r <= toRow; r += 1) setCell(sheet, r, col, '', 'course');
        if (toRow > fromRow) {
          sheet.merges.push({ s: { r: fromRow, c: col }, e: { r: toRow, c: col } });
        }
      }

      for (const [period, fillers] of day.fillersByPeriod) {
        const row = firstRow + period - 1;
        const label = fillers
          .map((f) => `${f.scheduleType === 'ASSIGNMENT' ? 'Assignment' : 'LMS'}\nReserved`)
          .join('\n\n');
        setCell(sheet, row, col, label, 'filler');
      }
    });
  }

  setWidths(sheet, [14, 9, 19, ...cohorts.map(() => 24)]);
  setHeight(sheet, 0, 26);
  setHeight(sheet, 1, 18);
  setHeight(sheet, 2, 20);
  for (let r = 3; r < 3 + 30; r += 1) setHeight(sheet, r, 26);

  return toSheetModel(sheet);
};

// ---------------------------------------------------------------------------
// Public model builder
// ---------------------------------------------------------------------------

/**
 * Build the whole export model.
 *
 * The caller passes the cohorts it already rendered (semester + section), so
 * the workbook contains exactly what is on screen. Re-grouping the raw
 * schedules here would re-create sibling cohorts for combined deliveries
 * (a "A+B" row would resurrect Section B) when the admin filters to Section A.
 */
export const buildTimetableExportModel = (
  context: TimetableExportContext,
  cohorts: TimetableCohort[]
): TimetableExportModel => {
  return {
    context,
    summary: buildSummarySheet(cohorts, context),
    cohorts: cohorts.map((cohort) => ({
      name: cohortSheetName(cohort),
      model: buildCohortSheet(cohort, context),
    })),
    master: buildMasterScheduleSheet(cohorts, context),
  };
};

// ---------------------------------------------------------------------------
// Workbook writer (spreadsheet library injected by the caller)
// ---------------------------------------------------------------------------

/**
 * Assemble the workbook. The spreadsheet library is injected so the caller
 * controls when (and whether) the heavy dependency is loaded.
 */
export const buildTimetableWorkbook = (
  XLSX: XlsxModule,
  model: TimetableExportModel
) => buildWorkbook(XLSX, exportSheetEntries(model), {
  Title: `Published Timetable — ${model.context.termLabel}`,
  Subject: `Published timetable export (${model.context.scopeLabel})`,
  Author: 'UniConnect',
  CreatedDate: new Date(model.context.exportedAt),
});

/** File name of the downloaded workbook. */
export const timetableExportFileName = (context: TimetableExportContext): string =>
  exportFileName('timetable', [context.termId, context.scopeLabel]);
