'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Loader2,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  apiFetch,
  getCourses,
  getMeetingRequirements,
  getOrganizationalUnits,
  getTeachingAssignments,
  getTeachingGroups,
  type CourseRecord,
  type OrganizationalUnitRecord,
} from '@/components/shared/api';
import { loadSpreadsheet } from '@/components/shared/excelExport';
import { useLanguage } from '@/components/shared/LanguageProvider';

export interface ParsedExcelRow {
  rowNumber: number;
  department: string;
  courseCode: string;
  semesterNo: number | null;
  meetingType: string;
  sessionsPerWeek: number;
  periodsPerSession: number;
  combined: boolean;
  sections: string[];
  lecturer: string;
}

interface ImportApiResult {
  ok: boolean;
  summary: {
    totalRows: number;
    processedRows: number;
    requirementsUpdated: number;
    assignmentsUpserted: number;
    combinedGroupsUpserted: number;
    errorCount: number;
  };
  errors: Array<{ row: number; message: string }>;
}

interface CurriculumExcelImportModalProps {
  open: boolean;
  onClose: () => void;
  /** Current draft/term id so assignments & combined classes target the right base term. */
  termId?: string | null;
  /** Admin has no staff unitId and can choose any ACADEMIC department; HOD is scoped to their own. */
  isAdmin: boolean;
  staff?: { unitId: string; unitName: string } | null;
  /** Called after a successful import so parent drawers refresh CMR, assignments, and combined classes. */
  onImported?: () => void;
}

// Bilingual UI copy (EN + MY) — rendered natively via useLanguage()
const COPY = {
  en: {
    title: 'Import Curriculum Excel (CMR, Combined Classes & Lecturers)',
    subtitle: 'Import Course Meeting Requirements (Lecture/Lab), Combined Classes, and Lecturer Assignments by department.',
    departmentLabel: 'Target Academic Faculty / Department',
    allDepartments: 'All Academic Faculties / Departments',
    sampleTitle: 'Sample Excel Structure (Required Format Before Importing)',
    sampleHint: 'Add one row per Lecture or Lab requirement. To assign different lecturers per section, use "A: Daw Thiri Win; B: U Kyaw Swar Lin". Both English and Burmese headers/values are supported.',
    downloadSample: 'Download Sample Excel (.xlsx)',
    downloading: 'Preparing sample…',
    uploadLabel: 'Upload Excel File (.xlsx, .xls, .csv)',
    chooseFile: 'Choose Excel File',
    parsedPreview: 'Parsed Rows Preview',
    noFileYet: 'Download the sample Excel above, fill in your department rows, then upload it here.',
    importBtn: 'Import to Database',
    importing: 'Importing…',
    close: 'Close',
    successToast: 'Excel curriculum import completed',
    cols: {
      department: 'Department',
      courseCode: 'Course Code',
      semester: 'Semester',
      meetingType: 'Meeting Type',
      sessionsPerWeek: 'Sessions / Week',
      periodsPerSession: 'Periods / Session',
      combined: 'Combined',
      sections: 'Sections',
      lecturer: 'Lecturer',
    },
    resultTitle: 'Import Summary',
    reqCount: 'Meeting Requirements Updated',
    assignCount: 'Lecturer Assignments Saved',
    groupCount: 'Combined Classes Saved',
    errCount: 'Row Warnings / Errors',
    yes: 'YES',
    no: 'NO',
  },
  my: {
    title: 'Excel ဖြင့် ဘာသာရပ်၊ ပေါင်းသင်နှင့် ဆရာတာဝန်ချထားမှု ထည့်သွင်းခြင်း',
    subtitle: 'ဌာနအလိုက် Course Meeting Requirements (Lecture/Lab)၊ ပေါင်းသင် (Combined Class) နှင့် ဆရာ/ဆရာမ တာဝန်ချထားမှုများကို Excel ဖြင့် တစ်ပြိုင်တည်း ထည့်သွင်းနိုင်ပါသည်။',
    departmentLabel: 'သက်ဆိုင်ရာ ပညာရေးမဟာဌာန / ဌာန',
    allDepartments: 'ပညာရေးမဟာဌာန / ဌာန အားလုံး',
    sampleTitle: 'နမူနာ Excel ဖွဲ့စည်းပုံ (Import မလုပ်မီ စစ်ဆေးရန်)',
    sampleHint: 'Lecture သို့မဟုတ် Lab တစ်ခုချင်းစီအတွက် တစ်တန်းစီ ထည့်ပါ။ အတန်းခွဲတစ်ခုချင်း ဆရာမတူပါက "A: Daw Thiri Win; B: U Kyaw Swar Lin" ပုံစံဖြင့် ရေးနိုင်ပါသည်။ အင်္ဂလိပ်နှင့် မြန်မာ ခေါင်းစဉ်/တန်ဖိုး နှစ်မျိုးလုံး လက်ခံပါသည်။',
    downloadSample: 'နမူနာ Excel (.xlsx) ဒေါင်းလုဒ်လုပ်မည်',
    downloading: 'နမူနာဖိုင် ပြင်ဆင်နေသည်…',
    uploadLabel: 'Excel ဖိုင်တင်မည် (.xlsx, .xls, .csv)',
    chooseFile: 'Excel ဖိုင် ရွေးချယ်မည်',
    parsedPreview: 'ဖတ်ရှုပြီးသော Excel အတန်းများ အစမ်းကြည့်ရန်',
    noFileYet: 'အပေါ်မှ နမူနာ Excel ကို ဒေါင်းလုဒ်လုပ်၍ ဌာနအလိုက် အချက်အလက်များ ဖြည့်စွက်ပြီး ဤနေရာတွင် ပြန်တင်ပါ။',
    importBtn: 'ဒေတာဘေ့စ်သို့ ထည့်သွင်းမည်',
    importing: 'ထည့်သွင်းနေသည်…',
    close: 'ပိတ်မည်',
    successToast: 'Excel အချက်အလက်များ ထည့်သွင်းပြီးပါပြီ',
    cols: {
      department: 'ဌာန (Department)',
      courseCode: 'ဘာသာရပ်ကုဒ်',
      semester: 'စာသင်နှစ်',
      meetingType: 'အမျိုးအစား (Lecture/Lab)',
      sessionsPerWeek: 'တစ်ပတ်အကြိမ်',
      periodsPerSession: 'တစ်ကြိမ်စာသင်ချိန်',
      combined: 'ပေါင်းသင် (YES/NO)',
      sections: 'အတန်းခွဲများ',
      lecturer: 'ဆရာ/ဆရာမ',
    },
    resultTitle: 'ထည့်သွင်းမှု ရလဒ်အကျဉ်းချုပ်',
    reqCount: 'ပြင်ဆင်ပြီး Meeting Requirements',
    assignCount: 'သိမ်းဆည်းပြီး ဆရာတာဝန်ချထားမှု',
    groupCount: 'သိမ်းဆည်းပြီး ပေါင်းသင်အတန်းများ',
    errCount: 'အမှား / သတိပေးချက်များ',
    yes: 'YES',
    no: 'NO',
  },
} as const;

const STATIC_SAMPLE_ROWS = [
  {
    department: 'FCS',
    courseCode: 'CST-3112',
    semester: 5,
    meetingType: 'LECTURE',
    sessionsPerWeek: 1,
    periodsPerSession: 2,
    combined: 'YES',
    sections: 'A, B, CT',
    lecturer: 'A: Daw Thiri Win; B: U Kyaw Swar Lin; CT: Daw Thiri Win',
  },
  {
    department: 'FCS',
    courseCode: 'CST-3112',
    semester: 5,
    meetingType: 'LECTURE',
    sessionsPerWeek: 2,
    periodsPerSession: 1,
    combined: 'YES',
    sections: 'A, B, CT',
    lecturer: 'A: Daw Thiri Win; B: U Kyaw Swar Lin; CT: Daw Thiri Win',
  },
  {
    department: 'FCST',
    courseCode: 'CST-3136',
    semester: 5,
    meetingType: 'LECTURE',
    sessionsPerWeek: 1,
    periodsPerSession: 2,
    combined: 'YES',
    sections: 'A, B, CT',
    lecturer: 'Daw Ei Mon Kyaw',
  },
  {
    department: 'FCST',
    courseCode: 'CST-3136',
    semester: 5,
    meetingType: 'LAB',
    sessionsPerWeek: 1,
    periodsPerSession: 2,
    combined: 'YES',
    sections: 'A, B, CT',
    lecturer: 'Daw Ei Mon Kyaw',
  },
  {
    department: 'FIS',
    courseCode: 'CS-3124',
    semester: 5,
    meetingType: 'LAB',
    sessionsPerWeek: 1,
    periodsPerSession: 2,
    combined: 'NO',
    sections: 'A, B',
    lecturer: 'A: U Htet Naing; B: Daw Su Su',
  },
];

function normalizeHeader(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s/_()-]+/g, '');
}

function matchColumnKey(header: string): keyof Omit<ParsedExcelRow, 'rowNumber'> | null {
  const h = normalizeHeader(header);
  if (!h) return null;
  if (h.includes('department') || h.includes('faculty') || h.includes('unit') || h.includes('ဌာန')) return 'department';
  if (h.includes('coursecode') || h === 'course' || h.includes('ဘာသာရပ်')) return 'courseCode';
  if (h.includes('semester') || h === 'sem' || h.includes('စာသင်နှစ်')) return 'semesterNo';
  if (h.includes('meetingtype') || h === 'type' || h.includes('lablecture') || h.includes('lecturelab') || h.includes('အမျိုးအစား')) return 'meetingType';
  if (
    h.includes('sessionsperweek') ||
    h.includes('sessionperweek') ||
    h.includes('sessionperperiod') ||
    h.includes('sessions') ||
    h.includes('တစ်ပတ်အကြိမ်')
  ) return 'sessionsPerWeek';
  if (
    h.includes('periodspersession') ||
    h.includes('periodpersession') ||
    h.includes('periods') ||
    h.includes('တစ်ကြိမ်စာသင်ချိန်')
  ) return 'periodsPerSession';
  if (h.includes('combined') || h.includes('combine') || h.includes('ပေါင်းသင်')) return 'combined';
  if (h.includes('section') || h.includes('အတန်းခွဲ')) return 'sections';
  if (h.includes('lecturer') || h.includes('teacher') || h.includes('staff') || h.includes('ဆရာ')) return 'lecturer';
  return null;
}

function parseBoolCell(raw: unknown): boolean {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === 'yes' || v === 'y' || v === 'true' || v === '1' || v === 'combined' || v === 'ဟုတ်' || v === 'ပေါင်းသင်';
}

function parseSemesterCell(raw: unknown): number | null {
  const m = String(raw ?? '').match(/\d+/);
  return m ? Number(m[0]) : null;
}

function parseSectionsCell(raw: unknown): string[] {
  return String(raw ?? '')
    .split(/[,+/&]+/)
    .map((s) => s.replace(/^section\s*/i, '').trim().toUpperCase())
    .filter(Boolean);
}

export default function CurriculumExcelImportModal({
  open,
  onClose,
  termId,
  isAdmin,
  staff,
  onImported,
}: CurriculumExcelImportModalProps) {
  const { lang } = useLanguage();
  const c = COPY[lang === 'my' ? 'my' : 'en'];

  const [academicUnits, setAcademicUnits] = useState<OrganizationalUnitRecord[]>([]);
  const [selectedUnitId, setSelectedUnitId] = useState<string>(isAdmin ? 'all' : staff?.unitId ?? '');
  const [downloadingLang, setDownloadingLang] = useState<'en' | 'my' | null>(null);
  const [fileName, setFileName] = useState('');
  const [parsedRows, setParsedRows] = useState<ParsedExcelRow[]>([]);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<ImportApiResult | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    getOrganizationalUnits()
      .then((list) => {
        setAcademicUnits(
          list
            .filter((u) => (u.unitType ?? '').toUpperCase() === 'ACADEMIC')
            .sort((a, b) => a.unitName.localeCompare(b.unitName)),
        );
      })
      .catch(() => {});
  }, [open]);

  const effectiveUnitId = isAdmin ? (selectedUnitId === 'all' ? undefined : selectedUnitId) : staff?.unitId;

  const selectedUnitName = useMemo(() => {
    if (!effectiveUnitId) return c.allDepartments;
    return (
      academicUnits.find((u) => u.unitId === effectiveUnitId)?.unitName ??
      staff?.unitName ??
      effectiveUnitId
    );
  }, [effectiveUnitId, academicUnits, staff?.unitName, c.allDepartments]);

  if (!open) return null;

  const handleDownloadSample = async (templateLang: 'en' | 'my') => {
    setDownloadingLang(templateLang);
    try {
      const XLSX = await loadSpreadsheet();
      const isMy = templateLang === 'my';

      // Pre-fill sample Excel with real courses from the selected department so
      // staff can edit directly and re-upload cleanly!
      const [courses, reqs, assignments, groups] = await Promise.all([
        getCourses(effectiveUnitId ? { unitId: effectiveUnitId } : undefined).catch(() => [] as CourseRecord[]),
        getMeetingRequirements(effectiveUnitId ? { unitId: effectiveUnitId } : undefined).catch(() => []),
        getTeachingAssignments(termId ? { termId } : undefined).catch(() => []),
        getTeachingGroups(termId ?? undefined).catch(() => []),
      ]);

      const unitById = new Map(academicUnits.map((u) => [u.unitId, u]));
      const groupByCourseId = new Map(groups.map((g) => [g.courseId, g]));

      const headers = isMy
        ? [
            'ဌာန',
            'ဘာသာရပ်ကုဒ်',
            'စာသင်နှစ်',
            'အမျိုးအစား',
            'တစ်ကြိမ်စာသင်ချိန်',
            'တစ်ပတ်အကြိမ်',
            'ပေါင်းသင်',
            'အတန်းခွဲများ',
            'ဆရာ/ဆရာမ',
          ]
        : [
            'Department',
            'Course Code',
            'Semester',
            'Meeting Type',
            'Periods Per Session',
            'Sessions Per Week',
            'Combined',
            'Sections',
            'Lecturer',
          ];

      const fmtType = (mt: string) => mt.toUpperCase();
      const fmtBool = (flag: boolean) => (flag ? 'YES' : 'NO');

      const dataRows: Array<Array<string | number>> = [];

      const academicCourseList = courses
        .filter((cr) => !isAdmin || academicUnits.length === 0 || unitById.has(cr.unitId))
        .sort((a, b) => a.semesterNo - b.semesterNo || a.courseCode.localeCompare(b.courseCode));

      for (const cr of academicCourseList) {
        const courseReqs = reqs.filter((r) => r.courseId === cr.courseId);
        const courseTAs = assignments.filter((a) => a.courseId === cr.courseId);
        const grp = groupByCourseId.get(cr.courseId);
        const deptLabel = unitById.get(cr.unitId)?.unitCode ?? cr.unitCode ?? '';

        const sectionsList = grp
          ? grp.members.map((m) => m.sectionName)
          : [...new Set(courseTAs.map((a) => a.sectionName))].sort();
        const sectionsStr = sectionsList.join(', ');

        let lecturerStr = '';
        if (grp && grp.members.length > 0) {
          const uniqueStaff = [...new Set(grp.members.map((m) => m.staffName))];
          lecturerStr =
            uniqueStaff.length === 1
              ? uniqueStaff[0]
              : grp.members.map((m) => `${m.sectionName}: ${m.staffName}`).join('; ');
        } else if (courseTAs.length > 0) {
          const uniqueStaff = [...new Set(courseTAs.map((a) => a.staffName))];
          lecturerStr =
            uniqueStaff.length === 1
              ? uniqueStaff[0]
              : courseTAs
                  .slice()
                  .sort((a, b) => a.sectionName.localeCompare(b.sectionName))
                  .map((a) => `${a.sectionName}: ${a.staffName}`)
                  .join('; ');
        }

        const effectiveReqs =
          courseReqs.length > 0
            ? courseReqs
            : [{ meetingType: 'LECTURE', sessionsPerWeek: 2, periodsPerSession: 2 }];

        for (const r of effectiveReqs) {
          dataRows.push([
            deptLabel,
            cr.courseCode,
            cr.semesterNo,
            fmtType(r.meetingType),
            r.periodsPerSession,
            r.sessionsPerWeek,
            fmtBool(Boolean(grp)),
            sectionsStr,
            lecturerStr,
          ]);
        }
      }

      if (dataRows.length === 0) {
        for (const s of STATIC_SAMPLE_ROWS) {
          dataRows.push([
            s.department,
            s.courseCode,
            s.semester,
            fmtType(s.meetingType),
            s.periodsPerSession,
            s.sessionsPerWeek,
            fmtBool(s.combined === 'YES'),
            s.sections,
            s.lecturer,
          ]);
        }
      }

      const wb = XLSX.utils.book_new();
      const ws = XLSX.utils.aoa_to_sheet([headers, ...dataRows]);

      // Merge shared course columns (Department, Course Code, Semester,
      // Combined, Sections, Lecturer) whenever the same course spans 2+ rows
      // (e.g. LECTURE + LAB or 1x2p + 2x1p).
      const MERGE_COLS = [0, 1, 2, 6, 7, 8];
      const merges: Array<{ s: { r: number; c: number }; e: { r: number; c: number } }> = [];
      let runStart = 0;
      while (runStart < dataRows.length) {
        const code = String(dataRows[runStart][1] ?? '').trim().toUpperCase();
        let runEnd = runStart;
        while (
          runEnd + 1 < dataRows.length &&
          String(dataRows[runEnd + 1][1] ?? '').trim().toUpperCase() === code &&
          code !== ''
        ) {
          runEnd++;
        }
        if (runEnd > runStart) {
          // +1 because row 0 is the header row
          const rStart = runStart + 1;
          const rEnd = runEnd + 1;
          for (const col of MERGE_COLS) {
            merges.push({ s: { r: rStart, c: col }, e: { r: rEnd, c: col } });
            const addr = XLSX.utils.encode_cell({ r: rStart, c: col });
            const cell = ws[addr] as { s?: Record<string, unknown> } | undefined;
            if (cell) {
              cell.s = { ...(cell.s ?? {}), alignment: { vertical: 'center', wrapText: true } };
            }
          }
        }
        runStart = runEnd + 1;
      }
      if (merges.length > 0) {
        ws['!merges'] = merges;
      }

      ws['!cols'] = [
        { wch: 14 },
        { wch: 14 },
        { wch: 10 },
        { wch: 14 },
        { wch: 18 },
        { wch: 18 },
        { wch: 11 },
        { wch: 16 },
        { wch: 42 },
      ];
      XLSX.utils.book_append_sheet(wb, ws, 'Curriculum Import');

      const guideRows = [
        ['Column / ကော်လံ', 'Accepted Values (EN / မြန်မာ)', 'Example / ဥပမာ'],
        ['Department / ဌာန', 'Academic unit code or full name', 'FCS, FCST, FIS, Faculty of Computer Science'],
        ['Course Code / ဘာသာရပ်ကုဒ်', 'Existing course code', 'CST-3112, CS-3124'],
        ['Semester / စာသင်နှစ်', 'Semester number (1–8)', '1, 3, 5, 7'],
        ['Meeting Type / အမျိုးအစား', 'LECTURE, LAB, PRACTICAL, or LISTENING', 'LECTURE, LAB, PRACTICAL, LISTENING'],
        ['Periods Per Session / တစ်ကြိမ်စာသင်ချိန်', 'Integer 1–2', '1, 2'],
        ['Sessions Per Week / တစ်ပတ်အကြိမ်', 'Integer 1–6', '1, 2, 4'],
        ['Combined / ပေါင်းသင်', 'YES or NO', 'YES, NO'],
        ['Sections / အတန်းခွဲများ', 'Comma or + separated sections', 'A, B, CT or A+B+C'],
        ['Lecturer / ဆရာ/ဆရာမ', 'Single name OR "A: Name1; B: Name2"', 'Daw Thiri Win OR A: U Htet Naing; B: Daw Su Su'],
      ];
      const guideWs = XLSX.utils.aoa_to_sheet(guideRows);
      guideWs['!cols'] = [{ wch: 34 }, { wch: 38 }, { wch: 44 }];
      XLSX.utils.book_append_sheet(wb, guideWs, 'Instructions');

      const slug = effectiveUnitId
        ? (unitById.get(effectiveUnitId)?.unitCode ?? 'department').toLowerCase()
        : 'all-departments';
      XLSX.writeFile(wb, `uniconnect-curriculum-template-${slug}-${templateLang}.xlsx`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not generate sample Excel');
    } finally {
      setDownloadingLang(null);
    }
  };

  const handleFileSelected = async (file: File | null) => {
    if (!file) return;
    setFileName(file.name);
    setResult(null);
    try {
      const XLSX = await loadSpreadsheet();
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: 'array' });
      const sheetName = wb.SheetNames[0];
      if (!sheetName) {
        toast.error('Excel file has no sheets');
        setParsedRows([]);
        return;
      }
      const ws = wb.Sheets[sheetName];
      const aoa = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' });
      if (aoa.length < 2) {
        toast.error('Excel sheet must contain a header row and at least one data row');
        setParsedRows([]);
        return;
      }

      const headerRow = aoa[0] as unknown[];
      const colMap = new Map<number, keyof Omit<ParsedExcelRow, 'rowNumber'>>();
      headerRow.forEach((cell, idx) => {
        const key = matchColumnKey(String(cell ?? ''));
        if (key && ![...colMap.values()].includes(key)) {
          colMap.set(idx, key);
        }
      });

      const out: ParsedExcelRow[] = [];
      for (let r = 1; r < aoa.length; r++) {
        const line = aoa[r] as unknown[];
        if (!line || line.every((cell) => String(cell ?? '').trim() === '')) continue;

        const row: ParsedExcelRow = {
          rowNumber: r + 1,
          department: '',
          courseCode: '',
          semesterNo: null,
          meetingType: 'LECTURE',
          sessionsPerWeek: 0,
          periodsPerSession: 0,
          combined: false,
          sections: [],
          lecturer: '',
        };

        for (const [colIdx, key] of colMap.entries()) {
          const val = line[colIdx];
          if (key === 'department') row.department = String(val ?? '').trim();
          else if (key === 'courseCode') row.courseCode = String(val ?? '').trim();
          else if (key === 'semesterNo') row.semesterNo = parseSemesterCell(val);
          else if (key === 'meetingType') row.meetingType = String(val ?? '').trim();
          else if (key === 'sessionsPerWeek') row.sessionsPerWeek = Number(val) || 0;
          else if (key === 'periodsPerSession') row.periodsPerSession = Number(val) || 0;
          else if (key === 'combined') row.combined = parseBoolCell(val);
          else if (key === 'sections') row.sections = parseSectionsCell(val);
          else if (key === 'lecturer') row.lecturer = String(val ?? '').trim();
        }

        // Carry down merged course cells when a course spans 2+ merged rows
        // (SheetJS leaves continuation rows blank in merged columns).
        const prev = out[out.length - 1];
        if (!row.courseCode && prev && (row.meetingType || row.sessionsPerWeek > 0 || row.periodsPerSession > 0)) {
          row.courseCode = prev.courseCode;
          if (!row.department) row.department = prev.department;
          if (row.semesterNo === null) row.semesterNo = prev.semesterNo;
          if (!row.combined) row.combined = prev.combined;
          if (row.sections.length === 0) row.sections = [...prev.sections];
          if (!row.lecturer) row.lecturer = prev.lecturer;
        }

        if (!row.department && effectiveUnitId) {
          row.department = academicUnits.find((u) => u.unitId === effectiveUnitId)?.unitCode ?? '';
        }
        out.push(row);
      }

      setParsedRows(out);
      if (out.length === 0) {
        toast.error('No valid data rows found in the uploaded file');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not parse Excel file');
      setParsedRows([]);
    }
  };

  const handleImport = async () => {
    if (parsedRows.length === 0 || importing) return;
    setImporting(true);
    setResult(null);
    try {
      const res = await apiFetch<ImportApiResult>('/api/curriculum/import-excel', {
        method: 'POST',
        body: JSON.stringify({
          termId: termId ?? undefined,
          rows: parsedRows,
        }),
      });
      setResult(res);
      toast.success(c.successToast);
      onImported?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Excel import failed');
    } finally {
      setImporting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4"
      style={{ background: 'rgba(9, 25, 35, 0.45)', backdropFilter: 'blur(6px)', WebkitBackdropFilter: 'blur(6px)' }}
      data-no-translate="true"
    >
      <div
        className="w-full max-w-4xl max-h-[90vh] bg-base-100 flex flex-col"
        style={{
          borderRadius: 'var(--radius-lg)',
          border: '1px solid var(--surface-border)',
          boxShadow: 'var(--shadow-lg)',
          overflow: 'hidden',
        }}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '16px 20px',
            borderBottom: '1px solid var(--surface)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <FileSpreadsheet size={18} style={{ color: 'var(--primary)' }} />
            <div>
              <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--accent)' }}>{c.title}</div>
              <div style={{ fontSize: 11.5, color: 'var(--text-lighter)', marginTop: 2 }}>{c.subtitle}</div>
            </div>
          </div>
          <button
            onClick={onClose}
            className="btn btn-ghost btn-sm btn-circle cursor-pointer"
            style={{ color: 'var(--text-light)' }}
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto" style={{ padding: '16px 20px', display: 'grid', gap: 16 }}>
          {/* Step 1: Department selector + Download Sample */}
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'flex-end',
              justifyContent: 'space-between',
              gap: 12,
              padding: '12px 14px',
              borderRadius: 'var(--radius-md)',
              background: 'var(--divider)',
              border: '1px solid var(--surface-border)',
            }}
          >
            <div style={{ flex: '1 1 260px' }}>
              <label style={{ display: 'block', fontSize: 11.5, fontWeight: 700, color: 'var(--accent)', marginBottom: 6 }}>
                {c.departmentLabel}
              </label>
              {isAdmin ? (
                <select
                  value={selectedUnitId}
                  onChange={(e) => setSelectedUnitId(e.target.value)}
                  className="w-full cursor-pointer"
                  style={{
                    fontSize: 12.5,
                    padding: '8px 12px',
                    borderRadius: 'var(--radius-md)',
                    border: '1.5px solid var(--surface-border)',
                    background: 'var(--base-100)',
                    color: 'var(--text)',
                    outline: 'none',
                  }}
                >
                  <option value="all">{c.allDepartments}</option>
                  {academicUnits.map((u) => (
                    <option key={u.unitId} value={u.unitId}>
                      {u.unitName} ({u.unitCode})
                    </option>
                  ))}
                </select>
              ) : (
                <div
                  style={{
                    fontSize: 12.5,
                    fontWeight: 600,
                    padding: '8px 12px',
                    borderRadius: 'var(--radius-md)',
                    border: '1.5px solid var(--surface-border)',
                    background: 'var(--base-100)',
                    color: 'var(--accent)',
                  }}
                >
                  {selectedUnitName}
                </div>
              )}
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => void handleDownloadSample('en')}
                disabled={downloadingLang !== null}
                className="btn btn-sm gap-1.5 cursor-pointer"
                style={{
                  background: 'var(--base-100)',
                  color: 'var(--primary)',
                  border: '1.5px solid var(--primary)',
                  fontWeight: 700,
                }}
              >
                {downloadingLang === 'en' ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                {downloadingLang === 'en' ? c.downloading : 'Sample Excel (EN)'}
              </button>
              <button
                type="button"
                onClick={() => void handleDownloadSample('my')}
                disabled={downloadingLang !== null}
                className="btn btn-sm gap-1.5 cursor-pointer"
                style={{
                  background: 'var(--primary)',
                  color: '#fff',
                  border: '1.5px solid var(--primary)',
                  fontWeight: 700,
                }}
              >
                {downloadingLang === 'my' ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                {downloadingLang === 'my' ? c.downloading : 'နမူနာ Excel (မြန်မာ)'}
              </button>
            </div>
          </div>

          {/* Step 2: Sample Excel Structure Preview */}
          <div>
            <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--accent)', marginBottom: 4 }}>
              {c.sampleTitle}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-light)', marginBottom: 8 }}>
              {c.sampleHint}
            </div>
            <div style={{ overflowX: 'auto', border: '1px solid var(--surface-border)', borderRadius: 'var(--radius-md)' }}>
              <table className="table table-xs w-full" style={{ fontSize: 11.5 }}>
                <thead>
                  <tr style={{ background: 'var(--divider)', color: 'var(--accent)' }}>
                    <th>{c.cols.department}</th>
                    <th>{c.cols.courseCode}</th>
                    <th>{c.cols.semester}</th>
                    <th>{c.cols.meetingType}</th>
                    <th>{c.cols.periodsPerSession}</th>
                    <th>{c.cols.sessionsPerWeek}</th>
                    <th>{c.cols.combined}</th>
                    <th>{c.cols.sections}</th>
                    <th>{c.cols.lecturer}</th>
                  </tr>
                </thead>
                <tbody>
                  {STATIC_SAMPLE_ROWS.map((s, idx) => {
                    const isContinuation =
                      idx > 0 && STATIC_SAMPLE_ROWS[idx - 1].courseCode === s.courseCode;
                    let span = 1;
                    if (!isContinuation) {
                      while (
                        idx + span < STATIC_SAMPLE_ROWS.length &&
                        STATIC_SAMPLE_ROWS[idx + span].courseCode === s.courseCode
                      ) {
                        span++;
                      }
                    }
                    return (
                      <tr key={idx}>
                        {!isContinuation && (
                          <td rowSpan={span} style={{ fontWeight: 600, verticalAlign: 'middle' }}>
                            {s.department}
                          </td>
                        )}
                        {!isContinuation && (
                          <td rowSpan={span} style={{ fontWeight: 700, color: 'var(--primary)', verticalAlign: 'middle' }}>
                            {s.courseCode}
                          </td>
                        )}
                        {!isContinuation && (
                          <td rowSpan={span} style={{ verticalAlign: 'middle' }}>
                            {s.semester}
                          </td>
                        )}
                        <td>
                          <span
                            className="badge badge-xs"
                            style={{
                              background: s.meetingType === 'LAB' ? 'rgba(139,92,246,0.14)' : 'rgba(40,114,161,0.12)',
                              color: s.meetingType === 'LAB' ? '#7c3aed' : 'var(--primary)',
                              border: 'none',
                              fontWeight: 700,
                            }}
                          >
                            {s.meetingType}
                          </span>
                        </td>
                        <td>{s.periodsPerSession}</td>
                        <td>{s.sessionsPerWeek}</td>
                        {!isContinuation && (
                          <td rowSpan={span} style={{ verticalAlign: 'middle' }}>
                            {s.combined}
                          </td>
                        )}
                        {!isContinuation && (
                          <td rowSpan={span} style={{ verticalAlign: 'middle' }}>
                            {s.sections}
                          </td>
                        )}
                        {!isContinuation && (
                          <td rowSpan={span} style={{ maxWidth: 220, whiteSpace: 'normal', verticalAlign: 'middle' }}>
                            {s.lecturer}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Step 3: File Upload */}
          <div>
            <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--accent)', marginBottom: 8 }}>
              {c.uploadLabel}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.xls,.csv"
                style={{ display: 'none' }}
                onChange={(e) => void handleFileSelected(e.target.files?.[0] ?? null)}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="btn btn-sm gap-1.5 cursor-pointer"
                style={{
                  background: 'var(--divider)',
                  color: 'var(--accent)',
                  border: '1.5px solid var(--surface-border)',
                  fontWeight: 600,
                }}
              >
                <Upload size={13} />
                {c.chooseFile}
              </button>
              {fileName ? (
                <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--primary)' }}>
                  {fileName} ({parsedRows.length})
                </span>
              ) : (
                <span style={{ fontSize: 11.5, color: 'var(--text-lighter)' }}>{c.noFileYet}</span>
              )}
            </div>
          </div>

          {/* Parsed Rows Preview */}
          {parsedRows.length > 0 && (
            <div>
              <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--accent)', marginBottom: 6 }}>
                {c.parsedPreview} ({parsedRows.length})
              </div>
              <div style={{ maxHeight: 200, overflow: 'auto', border: '1px solid var(--surface-border)', borderRadius: 'var(--radius-md)' }}>
                <table className="table table-xs w-full" style={{ fontSize: 11.5 }}>
                  <thead>
                    <tr style={{ background: 'var(--divider)', color: 'var(--accent)' }}>
                      <th>#</th>
                      <th>{c.cols.department}</th>
                      <th>{c.cols.courseCode}</th>
                      <th>{c.cols.semester}</th>
                      <th>{c.cols.meetingType}</th>
                      <th>{c.cols.periodsPerSession}</th>
                      <th>{c.cols.sessionsPerWeek}</th>
                      <th>{c.cols.combined}</th>
                      <th>{c.cols.sections}</th>
                      <th>{c.cols.lecturer}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {parsedRows.slice(0, 50).map((r) => (
                      <tr key={r.rowNumber}>
                        <td>{r.rowNumber}</td>
                        <td>{r.department || '—'}</td>
                        <td style={{ fontWeight: 700 }}>{r.courseCode}</td>
                        <td>{r.semesterNo ?? '—'}</td>
                        <td>{r.meetingType}</td>
                        <td>{r.periodsPerSession}</td>
                        <td>{r.sessionsPerWeek}</td>
                        <td>{r.combined ? c.yes : c.no}</td>
                        <td>{r.sections.join(', ') || '—'}</td>
                        <td style={{ maxWidth: 200, whiteSpace: 'normal' }}>{r.lecturer || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Result Summary */}
          {result && (
            <div
              style={{
                padding: '12px 14px',
                borderRadius: 'var(--radius-md)',
                background: result.errors.length > 0 ? 'rgba(245,158,11,0.08)' : 'rgba(16,185,129,0.08)',
                border: `1px solid ${result.errors.length > 0 ? 'rgba(245,158,11,0.35)' : 'rgba(16,185,129,0.35)'}`,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700, color: 'var(--accent)', marginBottom: 8 }}>
                {result.errors.length > 0 ? (
                  <AlertTriangle size={15} style={{ color: '#d97706' }} />
                ) : (
                  <CheckCircle2 size={15} style={{ color: '#059669' }} />
                )}
                {c.resultTitle}
              </div>
              <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 12, color: 'var(--text)' }}>
                <span>{c.reqCount}: <b>{result.summary.requirementsUpdated}</b></span>
                <span>{c.assignCount}: <b>{result.summary.assignmentsUpserted}</b></span>
                <span>{c.groupCount}: <b>{result.summary.combinedGroupsUpserted}</b></span>
                <span>{c.errCount}: <b>{result.summary.errorCount}</b></span>
              </div>
              {result.errors.length > 0 && (
                <ul style={{ marginTop: 8, paddingLeft: 18, fontSize: 11.5, color: '#b45309', maxHeight: 120, overflowY: 'auto' }}>
                  {result.errors.map((e, i) => (
                    <li key={i}>
                      {e.row > 0 ? `Row ${e.row}: ` : ''}{e.message}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 8,
            padding: '12px 20px',
            borderTop: '1px solid var(--surface)',
          }}
        >
          <button
            type="button"
            onClick={onClose}
            className="btn btn-ghost btn-sm cursor-pointer"
            style={{ color: 'var(--text-light)' }}
          >
            {c.close}
          </button>
          <button
            type="button"
            onClick={handleImport}
            disabled={importing || parsedRows.length === 0}
            className="btn btn-sm gap-1.5 border-none text-white cursor-pointer disabled:opacity-50"
            style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))' }}
          >
            {importing ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
            {importing ? c.importing : c.importBtn}
          </button>
        </div>
      </div>
    </div>
  );
}
