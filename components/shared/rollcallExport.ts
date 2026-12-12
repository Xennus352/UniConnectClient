// ============================================================================
// components/shared/rollcallExport.ts
//
// Builds the Excel (.xlsx) model of a Roll Call attendance sheet.
//
// Mirrors `components/shared/timetableExport.ts`: the module is PURE (no
// spreadsheet library is imported) and produces sheet models that are
//   1. previewed in the modal (`components/shared/ExportPreviewModal.tsx`)
//   2. written into the workbook by the shared writer
//
// The workbook contains
//   • "Summary"        — session facts + attendance statistics
//   • "Attendance"     — the roster table shown on screen
//   • "Attendance Grid"— a period x student grid (schedule-table shaped),
//                        the attendance twin of the timetable grid
// ============================================================================

import {
  createSheet,
  exportFileName,
  setCell,
  setHeight,
  setMergedCell,
  setWidths,
  toSheetModel,
  type ExportSheetModel,
} from '@/components/shared/excelExport';

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

export interface RollCallExportStudent {
  studentId: string;
  rollNo: string;
  name: string;
  year: string;
  present: boolean;
  remark?: string | null;
}

export interface RollCallExportSlot {
  slotId: string;
  periodNo: number;
  startTime: string;
  endTime: string;
}

export interface RollCallExportContext {
  courseCode: string;
  courseName: string;
  sectionName: string;
  semesterNo: number | null;
  sessionDate: string;
  sessionId: string;
  scheduleId: string;
  /** ISO timestamp of the export. */
  exportedAt: string;
}

export interface RollCallExportModel {
  context: RollCallExportContext;
  summary: ExportSheetModel;
  roster: ExportSheetModel;
  grid: ExportSheetModel;
}

export interface RollCallExportInput {
  context: RollCallExportContext;
  students: RollCallExportStudent[];
  slots: RollCallExportSlot[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const pad2 = (n: number): string => String(n).padStart(2, '0');

const formatClock = (value: string | undefined | null): string => {
  if (!value) return '';
  const m = /^(\d{1,2}):(\d{2})/.exec(value);
  return m ? `${pad2(Number(m[1]))}:${m[2]}` : value;
};

const slotTimeLabel = (slot: RollCallExportSlot): string => {
  const start = formatClock(slot.startTime);
  const end = formatClock(slot.endTime);
  return start && end ? `${start} – ${end}` : start || end || '';
};

const percent = (part: number, total: number): string =>
  total > 0 ? `${Math.round((part / total) * 1000) / 10}%` : '0%';

// ---------------------------------------------------------------------------
// Summary sheet
// ---------------------------------------------------------------------------

const buildSummarySheet = (
  students: RollCallExportStudent[],
  slots: RollCallExportSlot[],
  context: RollCallExportContext
): ExportSheetModel => {
  const sheet = createSheet();
  setMergedCell(sheet, 0, 0, 4, 'Attendance Export', 'title');

  const present = students.filter((s) => s.present).length;
  const absent = students.length - present;

  const meta: Array<[string, string]> = [
    ['Course', context.courseCode],
    ['Course Name', context.courseName || context.courseCode],
    ['Section', context.sectionName],
    ['Semester', context.semesterNo === null ? '—' : String(context.semesterNo)],
    ['Session Date', context.sessionDate],
    ['Session ID', context.sessionId],
    ['Scheduled Periods', String(slots.length)],
    ['Students', String(students.length)],
    ['Present', String(present)],
    ['Absent', String(absent)],
    ['Attendance Rate', percent(present, students.length)],
    ['Exported At', context.exportedAt],
  ];
  meta.forEach(([label, value], index) => {
    const row = 1 + index;
    setCell(sheet, row, 0, label, 'metaLabel');
    setMergedCell(sheet, row, 1, 4, value, 'metaValue');
  });

  // Attendance statistics table.
  const statsTitleRow = meta.length + 2;
  setMergedCell(sheet, statsTitleRow, 0, 2, 'Attendance Statistics', 'sectionTitle');
  const statsHeaderRow = statsTitleRow + 1;
  ['Status', 'Students', 'Share'].forEach((header, index) =>
    setCell(sheet, statsHeaderRow, index, header, 'tableHeader')
  );
  const stats: Array<[string, number, boolean]> = [
    ['Present', present, true],
    ['Absent', absent, false],
    ['Total', students.length, students.length > 0],
  ];
  stats.forEach(([label, count], index) => {
    const row = statsHeaderRow + 1 + index;
    setCell(sheet, row, 0, label, 'tableCell');
    setCell(sheet, row, 1, String(count), 'tableCell');
    setCell(sheet, row, 2, percent(count, students.length), 'tableCell');
  });

  setWidths(sheet, [22, 30, 16, 16, 16]);
  setHeight(sheet, 0, 28);
  setHeight(sheet, statsTitleRow, 20);
  setHeight(sheet, statsHeaderRow, 18);

  return toSheetModel(sheet);
};

// ---------------------------------------------------------------------------
// Roster sheet — the attendance table shown on screen
// ---------------------------------------------------------------------------

const buildRosterSheet = (
  students: RollCallExportStudent[],
  slots: RollCallExportSlot[],
  context: RollCallExportContext
): ExportSheetModel => {
  const sheet = createSheet();
  const headers = ['Roll No', 'Student', 'Year', 'Status', 'Attended Periods', 'Remark'];
  const lastCol = headers.length - 1;

  setMergedCell(sheet, 0, 0, lastCol, `${context.courseCode} — ${context.sectionName}`, 'title');
  setMergedCell(
    sheet,
    1,
    0,
    lastCol,
    `${context.sessionDate} · ${students.length} student${students.length === 1 ? '' : 's'} · ${slots.length} period${slots.length === 1 ? '' : 's'}`,
    'subtitle'
  );

  headers.forEach((header, index) => setCell(sheet, 2, index, header, 'tableHeader'));

  students.forEach((student, index) => {
    const row = 3 + index;
    setCell(sheet, row, 0, student.rollNo, 'tableCell');
    setCell(sheet, row, 1, student.name, 'tableCell');
    setCell(sheet, row, 2, student.year || '—', 'tableCell');
    setCell(sheet, row, 3, student.present ? 'Present' : 'Absent', student.present ? 'present' : 'absent');
    setCell(
      sheet,
      row,
      4,
      student.present ? String(slots.length) : '0',
      student.present ? 'present' : 'absent'
    );
    setCell(sheet, row, 5, student.remark || '', 'tableCell');
  });

  setWidths(sheet, [14, 32, 10, 14, 18, 28]);
  setHeight(sheet, 0, 26);
  setHeight(sheet, 1, 18);
  setHeight(sheet, 2, 20);

  return toSheetModel(sheet);
};

// ---------------------------------------------------------------------------
// Attendance grid sheet
//
// The attendance twin of the timetable grid: rows are periods, columns are
// students. Every cell says whether the student was present (P) or absent (A)
// in that period — a schedule table, not a flat list.
// ---------------------------------------------------------------------------

const buildGridSheet = (
  students: RollCallExportStudent[],
  slots: RollCallExportSlot[],
  context: RollCallExportContext
): ExportSheetModel => {
  const sheet = createSheet();
  const firstStudentCol = 3;
  const lastCol = firstStudentCol + students.length - 1;

  setMergedCell(
    sheet,
    0,
    0,
    Math.max(lastCol, 2),
    'Attendance Grid — period × student',
    'title'
  );
  setMergedCell(
    sheet,
    1,
    0,
    Math.max(lastCol, 2),
    `${context.courseCode} · ${context.sectionName} · ${context.sessionDate}`,
    'subtitle'
  );

  setCell(sheet, 2, 0, 'Period', 'gridHeader');
  setCell(sheet, 2, 1, 'Time', 'gridHeader');
  setCell(sheet, 2, 2, 'Status', 'gridHeader');
  students.forEach((student, index) => {
    setCell(
      sheet,
      2,
      firstStudentCol + index,
      student.rollNo ? `${student.rollNo} · ${student.name}` : student.name,
      'gridHeader'
    );
  });

  slots.forEach((slot, index) => {
    const row = 3 + index;
    setCell(sheet, row, 0, `P${slot.periodNo}`, 'gridTime');
    setCell(sheet, row, 1, slotTimeLabel(slot), 'gridTime');

    const presentCount = students.filter((s) => s.present).length;
    setCell(
      sheet,
      row,
      2,
      students.length === 0 ? '—' : `${presentCount}/${students.length}`,
      'gridTime'
    );

    students.forEach((student, studentIndex) => {
      setCell(
        sheet,
        row,
        firstStudentCol + studentIndex,
        student.present ? 'P' : 'A',
        student.present ? 'present' : 'absent'
      );
    });
  });

  setWidths(sheet, [10, 18, 10, ...students.map(() => 22)]);
  setHeight(sheet, 0, 26);
  setHeight(sheet, 1, 18);
  setHeight(sheet, 2, 24);
  for (let r = 3; r < 3 + slots.length; r += 1) setHeight(sheet, r, 22);

  return toSheetModel(sheet);
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export const buildRollCallExportModel = (input: RollCallExportInput): RollCallExportModel => ({
  context: input.context,
  summary: buildSummarySheet(input.students, input.slots, input.context),
  roster: buildRosterSheet(input.students, input.slots, input.context),
  grid: buildGridSheet(input.students, input.slots, input.context),
});

/** The sheets of the workbook, in the order they appear in the file. */
export const rollCallExportSheetEntries = (
  model: RollCallExportModel
): Array<{ name: string; model: ExportSheetModel }> => [
  { name: 'Summary', model: model.summary },
  { name: 'Attendance', model: model.roster },
  { name: 'Attendance Grid', model: model.grid },
];

/** File name of the downloaded workbook. */
export const rollCallExportFileName = (context: RollCallExportContext): string =>
  exportFileName('attendance', [
    context.courseCode,
    context.sectionName,
    // The session date is an ISO timestamp — only the calendar day is useful
    // in a file name.
    /^\d{4}-\d{2}-\d{2}/.test(context.sessionDate)
      ? context.sessionDate.slice(0, 10)
      : context.sessionDate,
  ]);

// ---------------------------------------------------------------------------
// Roll Call History Export (Per-Day History + Total Attendance Calculation)
// ---------------------------------------------------------------------------

export interface RollCallHistoryExportSession {
  sessionId: string;
  sessionDate: string;
  dayOfWeek: string;
  startTime: string;
  endTime: string;
  scheduledPeriods: number;
}

export interface RollCallHistoryExportCell {
  sessionId: string;
  status: string | null;
  attendedPeriods: number;
  scheduledPeriods: number;
  remark: string | null;
}

export interface RollCallHistoryExportStudent {
  studentId: string;
  rollNo: string;
  studentName: string;
  attendance: RollCallHistoryExportCell[];
  totalScheduledPeriods: number;
  totalAttendedPeriods: number;
  attendancePercentage: number;
}

export interface RollCallHistoryExportInput {
  courseCode: string;
  courseName: string;
  semesterNo: number | null;
  sectionLabel: string;
  month: string;
  exportedAt: string;
  sessions: RollCallHistoryExportSession[];
  students: RollCallHistoryExportStudent[];
}

export interface RollCallHistoryExportModel {
  summary: ExportSheetModel;
  perDay: ExportSheetModel;
  totals: ExportSheetModel;
}

const buildHistorySummarySheet = (input: RollCallHistoryExportInput): ExportSheetModel => {
  const sheet = createSheet();
  const totalScheduled = input.sessions.reduce((a, s) => a + s.scheduledPeriods, 0);
  const withData = input.students.filter((s) => s.totalScheduledPeriods > 0);
  const avgPct = withData.length
    ? Math.round((withData.reduce((a, s) => a + s.attendancePercentage, 0) / withData.length) * 100) / 100
    : 0;

  setMergedCell(sheet, 0, 0, 6, 'Roll Call History Summary', 'title');
  const meta: Array<[string, string]> = [
    ['Course', `${input.courseCode}${input.courseName ? ` — ${input.courseName}` : ''}`],
    ['Semester', input.semesterNo === null ? '—' : `Semester ${input.semesterNo}`],
    ['Section', input.sectionLabel || 'All Sections'],
    ['Month', input.month],
    ['Submitted Roll Call Sessions', String(input.sessions.length)],
    ['Total Scheduled Periods', String(totalScheduled)],
    ['Total Students', String(input.students.length)],
    ['Average Attendance %', `${avgPct.toFixed(2)}%`],
    ['Exported At', input.exportedAt],
  ];
  meta.forEach(([label, value], i) => {
    setCell(sheet, 1 + i, 0, label, 'metaLabel');
    setMergedCell(sheet, 1 + i, 1, 6, value, 'metaValue');
  });

  // Per-day session breakdown table
  const secTitleRow = meta.length + 2;
  setMergedCell(sheet, secTitleRow, 0, 6, 'Per-Day Roll Call Sessions', 'sectionTitle');
  const hdrRow = secTitleRow + 1;
  ['Date', 'Day', 'Time', 'Periods', 'Present', 'Absent', 'Attendance %'].forEach((h, c) =>
    setCell(sheet, hdrRow, c, h, 'tableHeader'),
  );
  input.sessions.forEach((sess, idx) => {
    const r = hdrRow + 1 + idx;
    const presentCnt = input.students.filter(
      (st) => st.attendance.find((c) => c.sessionId === sess.sessionId)?.status === 'PRESENT',
    ).length;
    const absentCnt = input.students.filter(
      (st) => st.attendance.find((c) => c.sessionId === sess.sessionId)?.status === 'ABSENT',
    ).length;
    const recorded = presentCnt + absentCnt;
    setCell(sheet, r, 0, sess.sessionDate, 'tableCell');
    setCell(sheet, r, 1, sess.dayOfWeek, 'tableCell');
    setCell(sheet, r, 2, `${formatClock(sess.startTime)}–${formatClock(sess.endTime)}`, 'tableCell');
    setCell(sheet, r, 3, String(sess.scheduledPeriods), 'tableCell');
    setCell(sheet, r, 4, String(presentCnt), 'present');
    setCell(sheet, r, 5, String(absentCnt), 'absent');
    setCell(sheet, r, 6, percent(presentCnt, recorded || input.students.length), 'tableCell');
  });

  setWidths(sheet, [16, 14, 16, 10, 12, 12, 15]);
  setHeight(sheet, 0, 26);
  return toSheetModel(sheet);
};

const buildHistoryPerDaySheet = (input: RollCallHistoryExportInput): ExportSheetModel => {
  const sheet = createSheet();
  const sessCols = input.sessions.map(
    (s) => `${s.sessionDate} (${s.scheduledPeriods}p)`,
  );
  const headers = ['Roll No', 'Student', ...sessCols, 'Attended', 'Scheduled', 'Attendance %'];
  const lastCol = Math.max(headers.length - 1, 2);

  setMergedCell(
    sheet,
    0,
    0,
    lastCol,
    `${input.courseCode} — ${input.sectionLabel || 'All'} · Per-Day Roll Call (${input.month})`,
    'title',
  );
  headers.forEach((h, c) => setCell(sheet, 1, c, h, 'tableHeader'));

  input.students.forEach((st, idx) => {
    const r = 2 + idx;
    setCell(sheet, r, 0, st.rollNo, 'tableCell');
    setCell(sheet, r, 1, st.studentName, 'tableCell');
    input.sessions.forEach((sess, sIdx) => {
      const cell = st.attendance.find((c) => c.sessionId === sess.sessionId);
      const text =
        cell?.status === 'PRESENT'
          ? cell.attendedPeriods >= cell.scheduledPeriods
            ? 'P'
            : `${cell.attendedPeriods}/${cell.scheduledPeriods}`
          : cell?.status === 'ABSENT'
            ? 'A'
            : '—';
      const style = cell?.status === 'PRESENT' ? 'present' : cell?.status === 'ABSENT' ? 'absent' : 'tableCell';
      setCell(sheet, r, 2 + sIdx, text, style);
    });
    const baseCol = 2 + input.sessions.length;
    setCell(sheet, r, baseCol, String(st.totalAttendedPeriods), 'tableCell');
    setCell(sheet, r, baseCol + 1, String(st.totalScheduledPeriods), 'tableCell');
    setCell(
      sheet,
      r,
      baseCol + 2,
      `${st.attendancePercentage.toFixed(1)}%`,
      st.attendancePercentage >= 75 ? 'present' : 'absent',
    );
  });

  // Daily Present & Absent summary rows
  const sumRow = 2 + input.students.length;
  setCell(sheet, sumRow, 0, 'TOTAL', 'metaLabel');
  setCell(sheet, sumRow, 1, 'Present / Absent per Day', 'metaLabel');
  input.sessions.forEach((sess, sIdx) => {
    const pCnt = input.students.filter(
      (st) => st.attendance.find((c) => c.sessionId === sess.sessionId)?.status === 'PRESENT',
    ).length;
    const aCnt = input.students.filter(
      (st) => st.attendance.find((c) => c.sessionId === sess.sessionId)?.status === 'ABSENT',
    ).length;
    setCell(sheet, sumRow, 2 + sIdx, `P:${pCnt} / A:${aCnt}`, 'metaValue');
  });

  setWidths(sheet, [14, 28, ...input.sessions.map(() => 16), 12, 12, 14]);
  setHeight(sheet, 0, 26);
  setHeight(sheet, 1, 22);
  return toSheetModel(sheet);
};

const buildHistoryTotalsSheet = (input: RollCallHistoryExportInput): ExportSheetModel => {
  const sheet = createSheet();
  const headers = [
    'Roll No',
    'Student',
    'Sessions Present',
    'Sessions Absent',
    'Attended Periods',
    'Scheduled Periods',
    'Attendance %',
    'Standing',
  ];
  setMergedCell(sheet, 0, 0, headers.length - 1, `${input.courseCode} — Total Attendance Calculation (${input.month})`, 'title');
  headers.forEach((h, c) => setCell(sheet, 1, c, h, 'tableHeader'));

  input.students.forEach((st, idx) => {
    const r = 2 + idx;
    const sessPresent = st.attendance.filter((c) => c.status === 'PRESENT').length;
    const sessAbsent = st.attendance.filter((c) => c.status === 'ABSENT').length;
    const eligible = st.totalScheduledPeriods === 0 || st.attendancePercentage >= 75;
    setCell(sheet, r, 0, st.rollNo, 'tableCell');
    setCell(sheet, r, 1, st.studentName, 'tableCell');
    setCell(sheet, r, 2, String(sessPresent), 'present');
    setCell(sheet, r, 3, String(sessAbsent), 'absent');
    setCell(sheet, r, 4, String(st.totalAttendedPeriods), 'tableCell');
    setCell(sheet, r, 5, String(st.totalScheduledPeriods), 'tableCell');
    setCell(sheet, r, 6, `${st.attendancePercentage.toFixed(1)}%`, eligible ? 'present' : 'absent');
    setCell(
      sheet,
      r,
      7,
      st.totalScheduledPeriods === 0 ? 'No Sessions' : eligible ? 'Eligible (>=75%)' : 'Below 75%',
      eligible ? 'present' : 'absent',
    );
  });

  setWidths(sheet, [14, 28, 16, 16, 16, 16, 14, 18]);
  setHeight(sheet, 0, 26);
  setHeight(sheet, 1, 22);
  return toSheetModel(sheet);
};

export const buildRollCallHistoryExportModel = (
  input: RollCallHistoryExportInput,
): RollCallHistoryExportModel => ({
  summary: buildHistorySummarySheet(input),
  perDay: buildHistoryPerDaySheet(input),
  totals: buildHistoryTotalsSheet(input),
});

export const rollCallHistoryExportSheetEntries = (
  model: RollCallHistoryExportModel,
): Array<{ name: string; model: ExportSheetModel }> => [
  { name: 'Summary', model: model.summary },
  { name: 'Per-Day History', model: model.perDay },
  { name: 'Student Totals', model: model.totals },
];

export const rollCallHistoryExportFileName = (
  courseCode: string,
  sectionLabel: string,
  month: string,
): string => exportFileName('rollcall-history', [courseCode, sectionLabel || 'all', month]);
