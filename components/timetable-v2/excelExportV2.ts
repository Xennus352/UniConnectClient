import type { V2GenerationSession, V2ScheduledSession } from '@/lib/timetable-v2/types';

const DAY_NAMES: Record<number, string> = {
  1: 'Monday',
  2: 'Tuesday',
  3: 'Wednesday',
  4: 'Thursday',
  5: 'Friday',
};

/**
 * Independent V2 Excel Export.
 * Displays all assigned lecturers without duplicating schedule rows
 * and without modifying V1 Excel export behavior.
 */
export async function exportTimetableV2Excel(
  generation: V2GenerationSession,
  schedules: readonly V2ScheduledSession[],
): Promise<string> {
  const mod = await import('xlsx-js-style');
  const XLSX = mod.default ?? mod;

  const headers = [
    'Course Code',
    'Course Name',
    'Semester',
    'Section',
    'Combined Sections',
    'Meeting Type',
    'Assigned Lecturers',
    'Weekly Session Frequency',
    'Total Weekly Periods',
    'Periods Per Session',
    'Day',
    'Period',
    'Room',
  ];

  const sorted = [...schedules].sort(
    (a, b) =>
      a.dayOfWeek - b.dayOfWeek ||
      a.startPeriodNo - b.startPeriodNo ||
      a.courseCode.localeCompare(b.courseCode),
  );

  const rows: Array<Array<string | number>> = sorted.map((s) => {
    const periodLabel =
      s.startPeriodNo === s.endPeriodNo
        ? `P${s.startPeriodNo}`
        : `P${s.startPeriodNo}-P${s.endPeriodNo}`;
    const isCombined = Boolean(s.combinedClassId || s.sectionIds.length > 1);
    return [
      s.courseCode,
      s.courseName,
      `Semester ${s.semesterNo}`,
      isCombined ? s.sectionNames.join(', ') : (s.sectionNames[0] ?? ''),
      isCombined ? s.sectionNames.join(' + ') : '—',
      s.meetingType,
      s.staffNames.join(', '),
      s.weeklySessionFrequency,
      s.totalWeeklyPeriods,
      s.periodsPerSession,
      DAY_NAMES[s.dayOfWeek] ?? `Day ${s.dayOfWeek}`,
      periodLabel,
      `${s.roomNumber} (${s.roomType})`,
    ];
  });

  const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  ws['!cols'] = [
    { wch: 14 },
    { wch: 30 },
    { wch: 12 },
    { wch: 14 },
    { wch: 18 },
    { wch: 13 },
    { wch: 34 },
    { wch: 22 },
    { wch: 19 },
    { wch: 18 },
    { wch: 12 },
    { wch: 10 },
    { wch: 24 },
  ];

  const headerStyle = {
    font: { bold: true, color: { rgb: 'FFFFFF' }, sz: 11 },
    fill: { fgColor: { rgb: '1E3A5F' } },
    alignment: { horizontal: 'center', vertical: 'center' },
  };
  for (let c = 0; c < headers.length; c++) {
    const addr = XLSX.utils.encode_cell({ r: 0, c });
    if (ws[addr]) ws[addr].s = headerStyle;
  }

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Timetable V2');

  const metaRows = [
    ['Timetable Generation V2 Metadata'],
    ['Generation Version', generation.generationVersion],
    ['Generation ID', generation.generationId],
    ['Academic Year', generation.academicYearLabel],
    ['Semester', `Semester ${generation.semesterNo}`],
    ['Random Seed', generation.randomSeed],
    ['Novelty Score', `${(generation.noveltyScore * 100).toFixed(1)}%`],
    ['Structural Identity', generation.structuralIdentity],
    ['Generated At', generation.createdAt],
  ];
  const metaWs = XLSX.utils.aoa_to_sheet(metaRows);
  metaWs['!cols'] = [{ wch: 24 }, { wch: 68 }];
  XLSX.utils.book_append_sheet(wb, metaWs, 'V2 Metadata');

  const fileName = `uniconnect-timetable-v2-sem${generation.semesterNo}-${generation.generationId.slice(0, 12)}.xlsx`;
  XLSX.writeFile(wb, fileName);
  return fileName;
}

export const V2_SAMPLE_EXCEL_HEADERS = [
  'Department',
  'Course Code',
  'Semester',
  'Meeting Type',
  'Sections',
  'Combined',
  'Total Weekly Periods',
  'Assigned Lecturers',
] as const;

export const V2_SAMPLE_EXCEL_ROWS: ReadonlyArray<ReadonlyArray<string | number>> = [
  ['FCS', 'CST-1102', 1, 'LECTURE', 'A,B,C', 'YES', 4, 'Daw Khin Myo Kyi, Daw Nay Zin Oo'],
  ['FCST', 'CST-1154', 1, 'LAB', 'A,B,C', 'NO', 4, 'Dr. Nang Kham Soe, Daw Nilar Soe'],
  ['PHYS', 'P-1101', 1, 'LECTURE', 'A,B,C', 'YES', 2, 'Dr. Aye Aye'],
  ['PHYS', 'P-1101', 1, 'PRACTICAL', 'A,B,C', 'NO', 2, 'Daw Hla Ohmar'],
  ['ENG', 'E-1101', 1, 'LISTENING', 'A,B,C', 'NO', 2, 'Daw Nu Nu'],
  ['FCS', 'CST-2124', 3, 'LECTURE', 'A,B,C', 'NO', 4, 'Daw Thida Win'],
  ['FCS', 'CST-2112', 3, 'LAB', 'A,B,C', 'NO', 2, 'Daw Yu Yu Wai'],
  ['FCS', 'CS-3117', 5, 'LAB', 'A,B', 'NO', 4, 'Daw Su Mon Win'],
];

/**
 * Generates and downloads a clean V2 Native Sample Curriculum Excel workbook
 * using `Total Weekly Periods` only (no legacy V1 PPS×SPW columns required).
 */
export async function downloadV2SampleExcel(): Promise<string> {
  const mod = await import('xlsx-js-style');
  const XLSX = mod.default ?? mod;

  const headers = [...V2_SAMPLE_EXCEL_HEADERS];
  const sampleRows = V2_SAMPLE_EXCEL_ROWS.map((r) => [...r]);

  const ws = XLSX.utils.aoa_to_sheet([headers, ...sampleRows]);
  ws['!cols'] = [
    { wch: 13 },
    { wch: 14 },
    { wch: 10 },
    { wch: 14 },
    { wch: 12 },
    { wch: 11 },
    { wch: 22 },
    { wch: 36 },
  ];

  const headerStyle = {
    font: { bold: true, color: { rgb: 'FFFFFF' }, sz: 11 },
    fill: { fgColor: { rgb: '1E3A5F' } },
    alignment: { horizontal: 'center', vertical: 'center' },
  };
  for (let c = 0; c < headers.length; c++) {
    const addr = XLSX.utils.encode_cell({ r: 0, c });
    if (ws[addr]) ws[addr].s = headerStyle;
  }

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'V2 Curriculum Sample');

  const fileName = 'uniconnect-v2-sample-curriculum-template.xlsx';
  XLSX.writeFile(wb, fileName);
  return fileName;
}
