'use client';

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
  Sparkles,
  RefreshCw,
  Plus,
  Trash2,
  Download,
  CheckCircle2,
  AlertTriangle,
  Building2,
  BookOpen,
  Blocks,
  Users,
  History,
  CalendarDays,
  Loader2,
  ShieldCheck,
  FileSpreadsheet,
  Upload,
  DoorOpen,
  Search,
  X,
  Eye,
} from 'lucide-react';
import type {
  V2AssignmentMode,
  V2CombinedClass,
  V2CourseMeetingRequirement,
  V2ElectiveBlock,
  V2GenerationMode,
  V2GenerationSession,
  V2GlobalGenerationResult,
  V2MeetingType,
  V2RoomRef,
  V2ScheduledSession,
  V2TeachingAssignment,
  V2ValidationReport,
} from '@/lib/timetable-v2/types';
import {
  formatRational,
  getAssignmentModeLabel,
  isConfirmedPhysicsCourse,
  resolvePhysicsComponentOwnership,
  resolveSeparateSectionOwnership,
} from '@/lib/timetable-v2/teaching-assignment-rules';
import {
  downloadV2SampleExcel,
  exportTimetableV2Excel,
  V2_SAMPLE_EXCEL_HEADERS,
  V2_SAMPLE_EXCEL_ROWS,
} from './excelExportV2';

interface RefCourse {
  courseId: string;
  courseCode: string;
  courseName: string;
  semesterId: string;
  semesterNo: number;
  unitCode: string;
}
interface RefSection {
  sectionId: string;
  sectionName: string;
}
interface RefSemester {
  semesterId: string;
  semesterNo: number;
  semesterName: string;
}
interface RefTerm {
  termId: string;
  academicYear: string;
  termName: string;
  isActive: boolean;
}
interface RefStaff {
  staffId: string;
  staffNo: string;
  staffName: string;
  unitName: string;
}
interface ReferencePayload {
  generationVersion: 'V2';
  database: string;
  courses: RefCourse[];
  sections: RefSection[];
  semesters: RefSemester[];
  academicTerms: RefTerm[];
  staff: RefStaff[];
  rooms: V2RoomRef[];
}

const DAY_LABELS: Record<number, string> = {
  1: 'Monday',
  2: 'Tuesday',
  3: 'Wednesday',
  4: 'Thursday',
  5: 'Friday',
};

const PERIOD_TIME_LABELS: Record<number, string> = {
  1: '9:00–10:00',
  2: '10:00–11:00',
  3: '11:00–12:00',
  4: '1:00–2:00',
  5: '2:00–3:00',
  6: '3:00–4:00',
};

const V2_GRID_HEADERS = ['P1', 'P2', 'P3', 'LUNCH', 'P4', 'P5', 'P6'] as const;
const V2_GRID_COLUMNS = '96px repeat(7, minmax(122px, 1fr))';
const V2_GRID_CELL_MIN_HEIGHT = 112;

const V2_CARD_META: Record<string, { label: string; fg: string; bg: string; cardBg: string; cardBorder: string }> = {
  LECTURE: {
    label: 'Lecture',
    fg: 'var(--primary)',
    bg: 'rgba(40,114,161,0.15)',
    cardBg: 'linear-gradient(135deg, rgba(40,114,161,0.14), rgba(40,114,161,0.05))',
    cardBorder: '1.5px solid rgba(40,114,161,0.35)',
  },
  LAB: {
    label: 'Lab',
    fg: '#059669',
    bg: 'rgba(16,185,129,0.15)',
    cardBg: 'linear-gradient(135deg, rgba(16,185,129,0.12), rgba(16,185,129,0.05))',
    cardBorder: '1.5px solid rgba(16,185,129,0.35)',
  },
  PRACTICAL: {
    label: 'Practical',
    fg: '#d97706',
    bg: 'rgba(217,119,6,0.15)',
    cardBg: 'linear-gradient(135deg, rgba(217,119,6,0.14), rgba(217,119,6,0.05))',
    cardBorder: '1.5px solid rgba(217,119,6,0.35)',
  },
  LISTENING: {
    label: 'Listening',
    fg: '#db2777',
    bg: 'rgba(236,72,153,0.15)',
    cardBg: 'linear-gradient(135deg, rgba(236,72,153,0.14), rgba(236,72,153,0.05))',
    cardBorder: '1.5px solid rgba(236,72,153,0.35)',
  },
  LMS: {
    label: 'LMS',
    fg: '#7c3aed',
    bg: 'rgba(139,92,246,0.15)',
    cardBg: 'linear-gradient(135deg, rgba(139,92,246,0.14), rgba(139,92,246,0.05))',
    cardBorder: '1.5px solid rgba(139,92,246,0.35)',
  },
  ASSIGNMENT: {
    label: 'Assignment',
    fg: '#d97706',
    bg: 'rgba(251,191,36,0.15)',
    cardBg: 'linear-gradient(135deg, rgba(251,191,36,0.14), rgba(251,191,36,0.05))',
    cardBorder: '1.5px solid rgba(251,191,36,0.35)',
  },
};

function v2MetaForSession(s: V2ScheduledSession) {
  if (s.activityKind === 'LMS') return V2_CARD_META.LMS;
  if (s.activityKind === 'ASSIGNMENT') return V2_CARD_META.ASSIGNMENT;
  return V2_CARD_META[s.meetingType] ?? V2_CARD_META.LECTURE;
}

/** Split a session into half-day segments so P3-P4 LAB renders cleanly on both sides of the vertical LUNCH strip. */
function v2SegmentsOf(s: V2ScheduledSession): Array<[number, number]> {
  if (s.startPeriodNo <= 3 && s.endPeriodNo >= 4) {
    return [
      [s.startPeriodNo, 3],
      [4, s.endPeriodNo],
    ];
  }
  return [[s.startPeriodNo, s.endPeriodNo]];
}

/** Clean, searchable multi-select lecturer picker (replaces unreadable native <select multiple>). */
function LecturerMultiPicker({
  label,
  hint,
  staff,
  selectedIds,
  onChange,
  maxSelect,
}: {
  label: string;
  hint?: string;
  staff: RefStaff[];
  selectedIds: string[];
  onChange: (ids: string[]) => void;
  maxSelect?: number;
}) {
  const [query, setQuery] = useState('');
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const staffById = useMemo(() => new Map(staff.map((s) => [s.staffId, s])), [staff]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return staff;
    return staff.filter(
      (s) =>
        s.staffName.toLowerCase().includes(q) ||
        s.staffNo.toLowerCase().includes(q) ||
        (s.unitName ?? '').toLowerCase().includes(q),
    );
  }, [staff, query]);

  const toggle = (id: string) => {
    if (selectedSet.has(id)) {
      onChange(selectedIds.filter((x) => x !== id));
    } else {
      if (maxSelect && selectedIds.length >= maxSelect) {
        toast.info(`Maximum ${maxSelect} lecturers can be selected here`);
        return;
      }
      onChange([...selectedIds, id]);
    }
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold" style={{ color: 'var(--text)' }}>
          {label}
        </span>
        <span
          className="badge badge-xs font-semibold"
          style={{
            background: selectedIds.length > 0 ? 'rgba(40,114,161,0.14)' : 'var(--divider)',
            color: selectedIds.length > 0 ? 'var(--primary)' : 'var(--text-light)',
            border: 'none',
          }}
        >
          {selectedIds.length} selected{maxSelect ? ` / max ${maxSelect}` : ''}
        </span>
      </div>
      {hint && (
        <div className="text-[11px]" style={{ color: 'var(--text-lighter)' }}>
          {hint}
        </div>
      )}

      {/* Selected Chips */}
      {selectedIds.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {selectedIds.map((id) => {
            const st = staffById.get(id);
            return (
              <span
                key={id}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold"
                style={{
                  background: 'rgba(40,114,161,0.12)',
                  color: 'var(--primary)',
                  border: '1px solid rgba(40,114,161,0.28)',
                }}
              >
                <span className="truncate max-w-[160px]">{st?.staffName ?? id}</span>
                <button
                  type="button"
                  onClick={() => toggle(id)}
                  aria-label={`Remove ${st?.staffName ?? id}`}
                  className="hover:opacity-75 cursor-pointer"
                >
                  <X size={11} />
                </button>
              </span>
            );
          })}
        </div>
      )}

      {/* Search Input */}
      <div className="relative">
        <Search
          size={13}
          className="absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
          style={{ color: 'var(--text-lighter)' }}
        />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search lecturer by name, ID, or department…"
          className="input input-xs input-bordered w-full pl-8"
        />
      </div>

      {/* Clean Scrollable Checkbox List */}
      <div
        className="max-h-40 overflow-y-auto divide-y rounded-lg"
        style={{
          border: '1px solid var(--surface-border)',
          background: 'var(--base-100)',
        }}
      >
        {filtered.length === 0 ? (
          <div className="p-3 text-center text-[11px]" style={{ color: 'var(--text-lighter)' }}>
            No lecturers match &ldquo;{query}&rdquo;
          </div>
        ) : (
          filtered.map((st) => {
            const checked = selectedSet.has(st.staffId);
            return (
              <label
                key={st.staffId}
                className="flex items-center justify-between gap-2 px-2.5 py-1.5 cursor-pointer transition-colors"
                style={{
                  background: checked ? 'rgba(40,114,161,0.08)' : 'transparent',
                }}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggle(st.staffId)}
                    className="checkbox checkbox-xs checkbox-primary shrink-0"
                  />
                  <span
                    className="text-xs truncate"
                    style={{
                      fontWeight: checked ? 700 : 500,
                      color: checked ? 'var(--accent)' : 'var(--text)',
                    }}
                  >
                    {st.staffName}
                  </span>
                </div>
                <span
                  className="text-[10px] font-mono shrink-0"
                  style={{ color: 'var(--text-lighter)' }}
                >
                  {st.staffNo}
                </span>
              </label>
            );
          })
        )}
      </div>
    </div>
  );
}

type ActiveTab = 'config' | 'import' | 'preview' | 'history' | 'rooms';

interface V2ImportPreviewResponse {
  mode: 'preview';
  fileName: string;
  detectedFormat: string;
  totalSheetRows: number;
  validRowCount: number;
  errorRowCount: number;
  blankSeparatorCount: number;
  mergedPaddingCount?: number;
  continuationRowCount: number;
  totalGhostCellsSuppressed?: number;
  projectionMs?: number;
  parseMs?: number;
  previewDurationMs?: number;
  validAggCount: number;
  invalidAggCount: number;
  hasAnyError: boolean;
  appliedCourseMappings?: Array<{
    sourceCode: string;
    sourceRows: number[];
    mappedCourseId: string;
    mappedCourseCode: string;
    mappedCourseName: string;
  }>;
  rows: Array<{
    rowNumber: number;
    isBlankSeparator: boolean;
    isMergedPadding?: boolean;
    isContinuation: boolean;
    department: string;
    courseCode: string;
    semesterNo: number | null;
    meetingTypeRaw: string;
    meetingType: string | null;
    sectionScope: string[];
    combined: boolean;
    assignedLecturersRaw: string;
    sourcePps: number | null;
    sourceSpw: number | null;
    calculatedTotalPeriods: number | null;
    status: 'VALID' | 'ERROR' | 'SKIPPED_BLANK';
    errors: Array<{ code: string; message: string }>;
    warnings: string[];
    suppressedGhostCount?: number;
  }>;
  aggregatedCmrs: Array<{
    key: string;
    department: string;
    sourceCourseCode?: string;
    courseCode: string;
    courseName?: string;
    mappedFromSourceCode?: string | null;
    catalogCandidates?: Array<{
      courseId: string;
      courseCode: string;
      courseName: string;
      semesterNo: number;
      matchReason: string;
    }>;
    semesterNo: number;
    sectionName: string | null;
    applicableSections: string[];
    meetingType: string;
    totalWeeklyPeriods: number;
    resolvedDistribution: Array<{ sessionsPerWeek: number; periodsPerSession: number }>;
    combined: boolean;
    allLecturers: string[];
    sourceRows: number[];
    existingConflict: boolean;
    status: 'VALID' | 'ERROR';
    errors: Array<{ code: string; message: string }>;
  }>;
  warnings: string[];
}

async function v2Fetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    cache: 'no-store',
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.message || `Request failed (${res.status})`) as Error & {
      payload?: unknown;
    };
    err.payload = data;
    throw err;
  }
  return data as T;
}

export default function TimetableV2Workspace() {
  const [refData, setRefData] = useState<ReferencePayload | null>(null);
  const [loadingRef, setLoadingRef] = useState(true);
  const [semesterId, setSemesterId] = useState('');
  const [academicYearId, setAcademicYearId] = useState('');
  const [activeTab, setActiveTab] = useState<ActiveTab>('config');

  // V2 Configuration state
  const [cmrs, setCmrs] = useState<V2CourseMeetingRequirement[]>([]);
  const [combinedClasses, setCombinedClasses] = useState<V2CombinedClass[]>([]);
  const [electiveBlocks, setElectiveBlocks] = useState<V2ElectiveBlock[]>([]);
  const [teachingAssignments, setTeachingAssignments] = useState<V2TeachingAssignment[]>([]);
  const [generations, setGenerations] = useState<V2GenerationSession[]>([]);
  const [showSamplePreview, setShowSamplePreview] = useState(false);
  /** Term-level multi-semester preview (when clicking a Term Session in History, loads all semesters for that term). */
  const [activeTermView, setActiveTermView] = useState<{
    academicYearId: string;
    academicYearLabel: string;
    semesters: Array<{ generation: V2GenerationSession; schedules: V2ScheduledSession[] }>;
  } | null>(null);
  const [loadingTermId, setLoadingTermId] = useState<string | null>(null);

  // Active generated timetable preview
  const [activeGeneration, setActiveGeneration] = useState<V2GenerationSession | null>(null);
  const [activeSchedules, setActiveSchedules] = useState<V2ScheduledSession[]>([]);
  const [activeValidation, setActiveValidation] = useState<V2ValidationReport | null>(null);
  const [previewSectionFilter, setPreviewSectionFilter] = useState<string>('ALL');
  const [previewDayFilter, setPreviewDayFilter] = useState<string>('ALL');
  const [previewIsSimulation, setPreviewIsSimulation] = useState(false);
  const [selectedSession, setSelectedSession] = useState<V2ScheduledSession | null>(null);
  const [selectedElectiveGroup, setSelectedElectiveGroup] = useState<V2ScheduledSession[] | null>(null);
  const [generating, setGenerating] = useState(false);

  // Phase 2.8: Global Multi-Semester Generation (Official vs Simulation-Only)
  const [globalSemesterIds, setGlobalSemesterIds] = useState<string[]>(['semester-1', 'semester-3', 'semester-5']);
  const [globalMode, setGlobalMode] = useState<V2GenerationMode>('OFFICIAL');
  const [globalExtraLabs, setGlobalExtraLabs] = useState<number>(0);
  const [runningGlobal, setRunningGlobal] = useState(false);
  const [globalResult, setGlobalResult] = useState<V2GlobalGenerationResult | null>(null);

  // CMR Form
  const [cmrCourseId, setCmrCourseId] = useState('');
  const [cmrSectionId, setCmrSectionId] = useState('');
  const [cmrMeetingType, setCmrMeetingType] = useState<V2MeetingType>('LECTURE');
  const [cmrTotalPeriods, setCmrTotalPeriods] = useState('4');
  const [cmrFreq, setCmrFreq] = useState('');
  const [cmrPps, setCmrPps] = useState('');
  const [cmrCombinedEligible, setCmrCombinedEligible] = useState(false);
  const [savingCmr, setSavingCmr] = useState(false);

  // Combined Class Form
  const [ccCourseId, setCcCourseId] = useState('');
  const [ccSectionIds, setCcSectionIds] = useState<string[]>([]);
  const [ccStaffIds, setCcStaffIds] = useState<string[]>([]);
  const [savingCc, setSavingCc] = useState(false);

  // Teaching Assignment Form (Phase 2.3: Auto-Distributed, Explicit Section Ownership, Physics Component Ownership)
  const [taCourseId, setTaCourseId] = useState('');
  const [taMode, setTaMode] = useState<V2AssignmentMode>('AUTO_DISTRIBUTED');
  const [taSectionIds, setTaSectionIds] = useState<string[]>([]);
  const [taStaffIds, setTaStaffIds] = useState<string[]>([]);
  const [taExplicitSectionMap, setTaExplicitSectionMap] = useState<Record<string, string>>({});
  const [taPhysicsLectureStaffId, setTaPhysicsLectureStaffId] = useState('');
  const [taPhysicsPracticalStaffId, setTaPhysicsPracticalStaffId] = useState('');
  const [savingTa, setSavingTa] = useState(false);

  // Phase 2 / 2.2: Excel Import Preview & Commit state (with explicit admin course mappings)
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importPreview, setImportPreview] = useState<V2ImportPreviewResponse | null>(null);
  const [importConflictPolicy, setImportConflictPolicy] = useState<'skip' | 'overwrite'>('skip');
  const [importAllowPartial, setImportAllowPartial] = useState(false);
  const [importCourseMappings, setImportCourseMappings] = useState<Record<string, string>>({});
  const [importRowFilter, setImportRowFilter] = useState<'ALL' | 'VALID' | 'ERROR'>('ALL');
  const [previewingImport, setPreviewingImport] = useState(false);
  const [committingImport, setCommittingImport] = useState(false);

  const handleInspectGlobalSemester = (sem: V2GlobalGenerationResult['semesters'][number], isSim: boolean) => {
    const syntheticSession: V2GenerationSession = {
      _id: sem.generationId,
      generationVersion: 'V2',
      generationId: sem.generationId,
      semesterId: sem.semesterId,
      semesterNo: sem.semesterNo,
      academicYearId,
      academicYearLabel: refData?.academicTerms.find((t) => t.termId === academicYearId)?.termName ?? academicYearId,
      randomSeed: sem.randomSeed,
      structuralIdentity: sem.structuralIdentity,
      structuralEntries: sem.structuralEntries,
      noveltyScore: sem.noveltyScore,
      status: 'COMPLETED',
      isRegeneration: false,
      parentGenerationId: null,
      scheduleCount: sem.sessions.length,
      distributionSummary: sem.distributionSummary,
      validationReport: sem.validationReport,
      createdBy: isSim ? 'SIMULATION_ONLY' : 'OFFICIAL_GLOBAL',
      createdAt: new Date().toISOString(),
    };
    setSemesterId(sem.semesterId);
    setActiveGeneration(syntheticSession);
    setActiveSchedules(sem.sessions);
    setActiveValidation(sem.validationReport);
    setPreviewIsSimulation(isSim);
    setPreviewSectionFilter('ALL');
    setPreviewDayFilter('ALL');
    setActiveTab('preview');
  };

  const handleRunGlobalV2 = async () => {
    if (!academicYearId || globalSemesterIds.length === 0) return;
    setRunningGlobal(true);
    setGlobalResult(null);
    try {
      const resp = await fetch('/api/v2/timetable/generations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'global',
          semesterIds: globalSemesterIds,
          academicYearId,
          generationMode: globalMode,
          hypotheticalExtraLabs: globalMode === 'SIMULATION' ? globalExtraLabs : 0,
        }),
      });
      const data = (await resp.json()) as V2GlobalGenerationResult;
      setGlobalResult(data);
      if (data.ok) {
        toast.success(
          data.simulationOnly
            ? `Simulation succeeded for Semesters ${data.selectedSemesters.join(', ')} (SIMULATION_ONLY — not persisted)`
            : `Official global generation persisted for Semesters ${data.selectedSemesters.join(', ')}`,
        );
        if (!data.simulationOnly && semesterId) await loadSemesterV2Data(semesterId);
      } else {
        toast.error(data.message ?? 'Global generation failed');
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Global generation error');
    } finally {
      setRunningGlobal(false);
    }
  };

  const loadReference = useCallback(async () => {
    setLoadingRef(true);
    try {
      const data = await v2Fetch<ReferencePayload>('/api/v2/timetable/reference');
      setRefData(data);
      const defaultSem = data.semesters.find((s) => s.semesterNo === 5) ?? data.semesters[0];
      const defaultTerm = data.academicTerms.find((t) => t.isActive) ?? data.academicTerms[0];
      if (defaultSem) setSemesterId((prev) => prev || defaultSem.semesterId);
      if (defaultTerm) setAcademicYearId((prev) => prev || defaultTerm.termId);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to load V2 reference data');
    } finally {
      setLoadingRef(false);
    }
  }, []);

  const loadSemesterV2Data = useCallback(async (semId: string) => {
    if (!semId) return;
    try {
      const [cmrList, ccList, ebList, taList, genPayload] = await Promise.all([
        v2Fetch<V2CourseMeetingRequirement[]>(`/api/v2/timetable/cmr?semesterId=${encodeURIComponent(semId)}`),
        v2Fetch<V2CombinedClass[]>(`/api/v2/timetable/combined-classes?semesterId=${encodeURIComponent(semId)}`),
        v2Fetch<V2ElectiveBlock[]>(`/api/v2/timetable/elective-blocks?semesterId=${encodeURIComponent(semId)}`),
        v2Fetch<V2TeachingAssignment[]>(`/api/v2/timetable/teaching-assignments?semesterId=${encodeURIComponent(semId)}`),
        v2Fetch<{ generations: V2GenerationSession[] }>(
          '/api/v2/timetable/generations',
        ),
      ]);
      setCmrs(cmrList);
      setCombinedClasses(ccList);
      setElectiveBlocks(ebList);
      setTeachingAssignments(taList);
      setGenerations(genPayload.generations);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to load V2 semester configuration');
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => {
      void loadReference();
    }, 0);
    return () => clearTimeout(t);
  }, [loadReference]);

  useEffect(() => {
    if (!semesterId) return;
    const t = setTimeout(() => {
      void loadSemesterV2Data(semesterId);
    }, 0);
    return () => clearTimeout(t);
  }, [semesterId, loadSemesterV2Data]);

  const currentSemester = useMemo(
    () => refData?.semesters.find((s) => s.semesterId === semesterId) ?? null,
    [refData, semesterId],
  );

  const semesterCourses = useMemo(() => {
    if (!refData || !currentSemester) return [];
    return refData.courses.filter(
      (c) => c.semesterId === currentSemester.semesterId || c.semesterNo === currentSemester.semesterNo,
    );
  }, [refData, currentSemester]);

  const toggleId = (list: string[], id: string): string[] =>
    list.includes(id) ? list.filter((x) => x !== id) : [...list, id];

  const handleSaveCmr = async () => {
    if (!cmrCourseId || !semesterId) {
      toast.error('Select a course first');
      return;
    }
    setSavingCmr(true);
    try {
      await v2Fetch('/api/v2/timetable/cmr', {
        method: 'POST',
        body: JSON.stringify({
          courseId: cmrCourseId,
          semesterId,
          sectionId: cmrSectionId || null,
          meetingType: cmrMeetingType,
          totalWeeklyPeriods: Number(cmrTotalPeriods),
          weeklySessionFrequency: cmrFreq ? Number(cmrFreq) : null,
          periodsPerSession: cmrPps ? Number(cmrPps) : null,
          combinedEligible: cmrMeetingType === 'LECTURE' ? cmrCombinedEligible : false,
        }),
      });
      toast.success('V2 CMR saved');
      await loadSemesterV2Data(semesterId);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save V2 CMR');
    } finally {
      setSavingCmr(false);
    }
  };

  const handleDeleteCmr = async (id: string) => {
    try {
      await v2Fetch(`/api/v2/timetable/cmr/${id}`, { method: 'DELETE' });
      toast.success('V2 CMR deleted');
      await loadSemesterV2Data(semesterId);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not delete V2 CMR');
    }
  };

  const handleSaveCombinedClass = async () => {
    if (!ccCourseId || !semesterId || ccSectionIds.length < 2 || ccStaffIds.length < 1) {
      toast.error('Select a course, at least 2 sections, and at least 1 lecturer');
      return;
    }
    setSavingCc(true);
    try {
      await v2Fetch('/api/v2/timetable/combined-classes', {
        method: 'POST',
        body: JSON.stringify({
          courseId: ccCourseId,
          semesterId,
          meetingType: 'LECTURE',
          sectionIds: ccSectionIds,
          staffIds: ccStaffIds,
        }),
      });
      toast.success('V2 Combined Lecture saved');
      setCcSectionIds([]);
      setCcStaffIds([]);
      await loadSemesterV2Data(semesterId);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save Combined Class');
    } finally {
      setSavingCc(false);
    }
  };

  const handleDeleteCombinedClass = async (id: string) => {
    try {
      await v2Fetch(`/api/v2/timetable/combined-classes/${id}`, { method: 'DELETE' });
      toast.success('V2 Combined Class deleted');
      await loadSemesterV2Data(semesterId);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not delete Combined Class');
    }
  };

  const selectedTaCourse = useMemo(
    () => semesterCourses.find((c) => c.courseId === taCourseId) ?? null,
    [semesterCourses, taCourseId],
  );

  const isSelectedTaPhysics = useMemo(
    () => isConfirmedPhysicsCourse(selectedTaCourse?.courseId, selectedTaCourse?.courseCode),
    [selectedTaCourse],
  );

  const taLivePreview = useMemo(() => {
    if (!selectedTaCourse || taSectionIds.length === 0) return null;
    const secNameById = new Map((refData?.sections ?? []).map((s) => [s.sectionId, s.sectionName]));
    const stNameById = new Map((refData?.staff ?? []).map((s) => [s.staffId, s.staffName]));
    const secNames = taSectionIds.map((id) => secNameById.get(id) ?? id);
    const courseCmrs = cmrs.filter((c) => c.courseId === selectedTaCourse.courseId);
    const totalPeriods = courseCmrs.reduce((sum, c) => sum + c.totalWeeklyPeriods, 0) || 4;
    const lecPeriods = courseCmrs.find((c) => c.meetingType === 'LECTURE')?.totalWeeklyPeriods ?? 2;
    const pracPeriods = courseCmrs.find((c) => c.meetingType === 'PRACTICAL')?.totalWeeklyPeriods ?? 2;

    if (taMode === 'COMPONENT_OWNERSHIP') {
      const phys = resolvePhysicsComponentOwnership({
        courseId: selectedTaCourse.courseId,
        courseCode: selectedTaCourse.courseCode,
        lecturePeriods: lecPeriods,
        practicalPeriods: pracPeriods,
        sections: secNames,
        explicitLectureOwner: taPhysicsLectureStaffId
          ? { staffId: taPhysicsLectureStaffId, staffName: stNameById.get(taPhysicsLectureStaffId) ?? taPhysicsLectureStaffId }
          : null,
        explicitPracticalOwner: taPhysicsPracticalStaffId
          ? { staffId: taPhysicsPracticalStaffId, staffName: stNameById.get(taPhysicsPracticalStaffId) ?? taPhysicsPracticalStaffId }
          : null,
        source: 'UI_EXPLICIT',
      });
      return {
        ok: phys.ok,
        totalPeriods: phys.totalTimetablePeriods,
        summaryLines: [
          `LECTURE (${lecPeriods}p): ${phys.lectureOwner?.staffName ?? 'Unassigned'}`,
          `PRACTICAL (${pracPeriods}p): ${phys.practicalOwner?.staffName ?? 'Unassigned'}`,
        ],
        workloadCredits: phys.workloadCredits,
        issues: phys.issues,
      };
    }

    if (taMode === 'SECTION_OWNERSHIP') {
      const explicitByName: Record<string, Array<{ staffId: string; staffName: string }>> = {};
      for (const sid of taSectionIds) {
        const sName = secNameById.get(sid) ?? sid;
        const chosenStaff = taExplicitSectionMap[sid];
        if (chosenStaff) {
          explicitByName[sName] = [{ staffId: chosenStaff, staffName: stNameById.get(chosenStaff) ?? chosenStaff }];
        }
      }
      const res = resolveSeparateSectionOwnership({
        sections: secNames,
        periodsPerSection: totalPeriods,
        explicitSectionMap: explicitByName,
        source: 'UI_EXPLICIT',
      });
      return {
        ok: res.ok,
        totalPeriods,
        summaryLines: Object.entries(res.sectionOwners).map(
          ([sec, owners]) => `Sec ${sec} → ${owners.map((o) => o.staffName).join(', ')}`,
        ),
        workloadCredits: res.workloadCredits,
        issues: res.issues,
      };
    }

    const res = resolveSeparateSectionOwnership({
      sections: secNames,
      periodsPerSection: totalPeriods,
      unprefixedLecturers: taStaffIds.map((id) => ({ staffId: id, staffName: stNameById.get(id) ?? id })),
      source: 'UI_AUTO',
    });
    return {
      ok: res.ok,
      totalPeriods,
      summaryLines: Object.entries(res.sectionOwners).map(
        ([sec, owners]) => `Sec ${sec} → ${owners.map((o) => o.staffName).join(', ')}`,
      ),
      workloadCredits: res.workloadCredits,
      issues: res.issues,
    };
  }, [
    selectedTaCourse,
    taSectionIds,
    taMode,
    taStaffIds,
    taExplicitSectionMap,
    taPhysicsLectureStaffId,
    taPhysicsPracticalStaffId,
    refData,
    cmrs,
  ]);

  const handleSaveTeachingAssignment = async () => {
    if (!taCourseId || !semesterId || taSectionIds.length === 0) {
      toast.error('Select a course and at least 1 section');
      return;
    }
    if (taLivePreview && !taLivePreview.ok) {
      toast.error(taLivePreview.issues[0]?.message ?? 'Fix validation errors before saving');
      return;
    }
    setSavingTa(true);
    try {
      let payload: Record<string, unknown>;
      if (taMode === 'COMPONENT_OWNERSHIP') {
        payload = {
          courseId: taCourseId,
          semesterId,
          sectionIds: taSectionIds,
          assignmentMode: 'COMPONENT_OWNERSHIP',
          componentAssignments: {
            LECTURE: taPhysicsLectureStaffId ? [taPhysicsLectureStaffId] : [],
            PRACTICAL: taPhysicsPracticalStaffId ? [taPhysicsPracticalStaffId] : [],
          },
        };
      } else if (taMode === 'SECTION_OWNERSHIP') {
        const sectionMappings: Record<string, string[]> = {};
        for (const sid of taSectionIds) {
          if (taExplicitSectionMap[sid]) sectionMappings[sid] = [taExplicitSectionMap[sid]];
        }
        payload = {
          courseId: taCourseId,
          semesterId,
          sectionIds: taSectionIds,
          assignmentMode: 'SECTION_OWNERSHIP',
          sectionMappings,
        };
      } else {
        payload = {
          courseId: taCourseId,
          semesterId,
          sectionIds: taSectionIds,
          staffIds: taStaffIds,
          assignmentMode: 'AUTO_DISTRIBUTED',
          autoDistribute: true,
        };
      }
      await v2Fetch('/api/v2/timetable/teaching-assignments', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      toast.success('V2 Teaching Assignment saved');
      setTaSectionIds([]);
      setTaStaffIds([]);
      setTaExplicitSectionMap({});
      setTaPhysicsLectureStaffId('');
      setTaPhysicsPracticalStaffId('');
      await loadSemesterV2Data(semesterId);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save Teaching Assignment');
    } finally {
      setSavingTa(false);
    }
  };

  const handleDeleteTeachingAssignment = async (id: string) => {
    try {
      await v2Fetch(`/api/v2/timetable/teaching-assignments/${id}`, { method: 'DELETE' });
      toast.success('V2 Teaching Assignment deleted');
      await loadSemesterV2Data(semesterId);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not delete Teaching Assignment');
    }
  };

  const handleGenerateV2 = async (isRegeneration: boolean) => {
    if (!semesterId || !academicYearId || generating) return;
    setGenerating(true);
    try {
      const res = await v2Fetch<{
        ok: true;
        generation: V2GenerationSession;
        schedules: V2ScheduledSession[];
        validationReport: V2ValidationReport;
        attemptsUsed: number;
      }>('/api/v2/timetable/generations', {
        method: 'POST',
        body: JSON.stringify({
          semesterId,
          academicYearId,
          isRegeneration,
          parentGenerationId: isRegeneration ? activeGeneration?.generationId ?? null : null,
        }),
      });
      setActiveGeneration(res.generation);
      setActiveSchedules(res.schedules);
      setActiveValidation(res.validationReport);
      setPreviewIsSimulation(false);
      setActiveTab('preview');
      toast.success(
        isRegeneration
          ? `Regenerate V2 succeeded (${res.schedules.length} sessions, ${(res.generation.noveltyScore * 100).toFixed(0)}% novel)`
          : `Generate Timetable V2 succeeded (${res.schedules.length} sessions)`,
      );
      await loadSemesterV2Data(semesterId);
    } catch (e) {
      const err = e as Error;
      toast.error(err.message || 'Timetable V2 generation failed');
      await loadSemesterV2Data(semesterId);
    } finally {
      setGenerating(false);
    }
  };

  /** Open ALL semester timetables generated in a given Session (like V1 session view). */
  const handleOpenTermHistory = async (
    termId: string,
    termLabel: string,
    latestGensForTerm: V2GenerationSession[],
  ) => {
    if (latestGensForTerm.length === 0) return;
    setLoadingTermId(termId);
    try {
      const loaded = await Promise.all(
        latestGensForTerm
          .sort((a, b) => a.semesterNo - b.semesterNo)
          .map((g) =>
            v2Fetch<{ generation: V2GenerationSession; schedules: V2ScheduledSession[] }>(
              `/api/v2/timetable/generations/${encodeURIComponent(g.generationId)}`,
            ),
          ),
      );
      setActiveTermView({
        academicYearId: termId,
        academicYearLabel: termLabel,
        semesters: loaded,
      });
      const first = loaded[0];
      if (first) {
        setSemesterId(first.generation.semesterId);
        setActiveGeneration(first.generation);
        setActiveSchedules(first.schedules);
        setActiveValidation(first.generation.validationReport);
        setPreviewIsSimulation(false);
        setPreviewSectionFilter('ALL');
        setPreviewDayFilter('ALL');
        setActiveTab('preview');
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not load term timetables');
    } finally {
      setLoadingTermId(null);
    }
  };

  const handleDeleteGenerationBatch = async (genIds: string[]) => {
    try {
      await Promise.all(
        genIds.map((id) =>
          v2Fetch(`/api/v2/timetable/generations/${encodeURIComponent(id)}`, {
            method: 'DELETE',
          }),
        ),
      );
      if (activeGeneration && genIds.includes(activeGeneration.generationId)) {
        setActiveGeneration(null);
        setActiveSchedules([]);
        setActiveValidation(null);
        setActiveTermView(null);
      }
      toast.success('Generation session deleted');
      await loadSemesterV2Data(semesterId);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not delete generation session');
    }
  };

  const handleExportExcelV2 = async () => {
    if (!activeGeneration || activeSchedules.length === 0) return;
    try {
      const fileName = await exportTimetableV2Excel(activeGeneration, activeSchedules);
      toast.success(`Exported ${fileName}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'V2 Excel export failed');
    }
  };

  const handlePreviewExcelImport = async (overrideMappings?: Record<string, string>) => {
    if (!importFile) {
      toast.error('Choose an Excel (.xlsx / .xls) file first');
      return;
    }
    setPreviewingImport(true);
    try {
      const fd = new FormData();
      fd.append('file', importFile);
      fd.append('mode', 'preview');
      const activeMappings = overrideMappings ?? importCourseMappings;
      if (Object.keys(activeMappings).length > 0) {
        fd.append('courseMappings', JSON.stringify(activeMappings));
      }
      const res = await fetch('/api/v2/timetable/import-excel', { method: 'POST', body: fd });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.message || 'Preview failed');
      setImportPreview(data as V2ImportPreviewResponse);
      toast.success(
        `Preview ready: ${data.validRowCount} valid rows, ${data.errorRowCount} error rows, ${data.invalidAggCount} unresolved/invalid CMRs`,
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not preview Excel');
    } finally {
      setPreviewingImport(false);
    }
  };

  const handleCommitExcelImport = async () => {
    if (!importFile) return;
    setCommittingImport(true);
    try {
      const fd = new FormData();
      fd.append('file', importFile);
      fd.append('mode', 'commit');
      fd.append('conflictPolicy', importConflictPolicy);
      fd.append('allowPartial', importAllowPartial ? 'true' : 'false');
      if (Object.keys(importCourseMappings).length > 0) {
        fd.append('courseMappings', JSON.stringify(importCourseMappings));
      }
      const res = await fetch('/api/v2/timetable/import-excel', { method: 'POST', body: fd });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.message || 'Import commit failed');
      toast.success(
        `V2 Import committed: ${data.cmrsCreated} CMRs created, ${data.cmrsUpdated} updated, ${data.cmrsSkipped} skipped, ${data.combinedSaved} combined, ${data.assignmentsSaved} assignments`,
      );
      if (semesterId) await loadSemesterV2Data(semesterId);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not commit V2 Excel import');
    } finally {
      setCommittingImport(false);
    }
  };

  const generationSessions = useMemo(() => {
    const sorted = [...generations].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const groups: Array<{
      batchKey: string;
      academicYearId: string;
      academicYearLabel: string;
      createdAt: string;
      items: V2GenerationSession[];
    }> = [];
    for (const g of sorted) {
      const gTime = new Date(g.createdAt).getTime();
      const existing = groups.find(
        (grp) =>
          grp.academicYearId === g.academicYearId &&
          Math.abs(new Date(grp.createdAt).getTime() - gTime) <= 15_000 &&
          !grp.items.some((x) => x.semesterNo === g.semesterNo),
      );
      if (existing) {
        existing.items.push(g);
      } else {
        groups.push({
          batchKey: `${g.academicYearId}|${g.generationId}`,
          academicYearId: g.academicYearId,
          academicYearLabel: g.academicYearLabel || g.academicYearId,
          createdAt: g.createdAt,
          items: [g],
        });
      }
    }
    for (const grp of groups) {
      grp.items.sort((a, b) => a.semesterNo - b.semesterNo);
    }
    return groups;
  }, [generations]);

  const filteredPreviewSchedules = useMemo(() => {
    if (previewSectionFilter === 'ALL') return activeSchedules;
    return activeSchedules.filter((s) => s.sectionIds.includes(previewSectionFilter));
  }, [activeSchedules, previewSectionFilter]);

  const roomStats = useMemo(() => {
    const list = refData?.rooms ?? [];
    return {
      total: list.length,
      classrooms: list.filter((r) => r.roomType === 'CLASS'),
      theatres: list.filter((r) => r.roomType === 'THEATRE'),
      labs: list.filter((r) => r.roomType === 'LAB'),
      practicalLabs: list.filter((r) => r.roomType === 'PRACTICAL_LAB'),
      languageLabs: list.filter((r) => r.roomType === 'LANGUAGE_LAB'),
    };
  }, [refData]);

  if (loadingRef) {
    return (
      <div className="flex items-center justify-center py-24 gap-2 text-sm" style={{ color: 'var(--text-light)' }}>
        <Loader2 size={18} className="animate-spin" /> Loading Timetable Generation V2…
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* V2 Header Banner */}
      <div
        className="bg-base-100 p-5 flex flex-wrap items-center justify-between gap-4"
        style={{
          borderRadius: 'var(--radius-lg)',
          border: '1.5px solid var(--primary)',
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className="badge badge-sm font-bold"
              style={{ background: 'var(--primary)', color: '#fff', border: 'none' }}
            >
              VERSION 2 (INDEPENDENT)
            </span>
            <span
              className="badge badge-sm font-semibold"
              style={{ background: 'rgba(16,185,129,0.14)', color: '#059669', border: 'none' }}
            >
              DB: {refData?.database ?? 'uniconnect_clone'}
            </span>
          </div>
          <h1 style={{ fontSize: 24, fontWeight: 800, color: 'var(--accent)', margin: '6px 0 2px' }}>
            Timetable Generation V2
          </h1>
          <p style={{ fontSize: 13, color: 'var(--text-light)', margin: 0 }}>
            Independent V2 solver, CMR distribution, Combined Lecture rules, multi-lecturer assignments, and isolated V2 history.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <select
            aria-label="Academic Year"
            value={academicYearId}
            onChange={(e) => setAcademicYearId(e.target.value)}
            className="select select-sm select-bordered"
          >
            {(refData?.academicTerms ?? []).map((t) => (
              <option key={t.termId} value={t.termId}>
                {t.termName}
              </option>
            ))}
          </select>

          <select
            aria-label="Semester"
            value={semesterId}
            onChange={(e) => setSemesterId(e.target.value)}
            className="select select-sm select-bordered"
          >
            {(refData?.semesters ?? []).map((s) => (
              <option key={s.semesterId} value={s.semesterId}>
                Semester {s.semesterNo}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => void handleGenerateV2(false)}
            disabled={generating || !semesterId || !academicYearId}
            className="btn btn-sm gap-1.5 border-none text-white cursor-pointer"
            style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))', fontWeight: 700 }}
          >
            {generating ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
            Generate Timetable V2
          </button>

          {activeGeneration && (
            <button
              type="button"
              onClick={() => void handleGenerateV2(true)}
              disabled={generating}
              className="btn btn-sm gap-1.5 cursor-pointer"
              style={{
                background: 'var(--divider)',
                color: 'var(--primary)',
                border: '1.5px solid var(--primary)',
                fontWeight: 700,
              }}
            >
              {generating ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
              Regenerate V2
            </button>
          )}
        </div>
      </div>

      {/* Phase 2.8: Global Multi-Semester Generation (Official vs Simulation-Only) */}
      <div
        className="p-4 sm:p-5 flex flex-col gap-3.5"
        style={{
          background: 'var(--base-100)',
          border: '1px solid var(--surface-border)',
          borderRadius: 'var(--radius-lg)',
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        <div className="flex items-start justify-between flex-wrap gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-extrabold" style={{ color: 'var(--accent)' }}>
                Global Multi-Semester Generation (V2)
              </span>
              <span
                className="badge badge-sm font-semibold"
                style={{ background: 'var(--divider)', color: 'var(--text)', border: 'none' }}
              >
                Official LABs: {roomStats.labs.length} ({roomStats.labs.map((r) => r.roomNumber).sort().join(', ')})
              </span>
              {globalMode === 'SIMULATION' && (
                <span className="badge badge-sm badge-warning font-bold">
                  SIMULATION_ONLY — NOT PERSISTED / NOT PUBLISHABLE
                </span>
              )}
            </div>
            <p className="text-xs m-0" style={{ color: 'var(--text-light)' }}>
              Solves selected semesters together with zero cross-semester lecturer or physical room conflicts.
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {/* Semester Toggle Pills */}
            <div className="flex items-center gap-1.5">
              {(['semester-1', 'semester-3', 'semester-5'] as const).map((sid) => {
                const checked = globalSemesterIds.includes(sid);
                const label = sid.replace('semester-', 'Sem ');
                return (
                  <label
                    key={sid}
                    className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold cursor-pointer transition-colors"
                    style={{
                      background: checked ? 'rgba(40,114,161,0.12)' : 'var(--divider)',
                      color: checked ? 'var(--primary)' : 'var(--text-light)',
                      border: `1px solid ${checked ? 'rgba(40,114,161,0.35)' : 'var(--surface-border)'}`,
                    }}
                  >
                    <input
                      type="checkbox"
                      className="checkbox checkbox-xs checkbox-primary"
                      checked={checked}
                      onChange={() =>
                        setGlobalSemesterIds((prev) =>
                          checked ? prev.filter((x) => x !== sid) : [...prev, sid],
                        )
                      }
                    />
                    {label}
                  </label>
                );
              })}
            </div>

            <select
              aria-label="Global Generation Mode"
              value={globalMode}
              onChange={(e) => {
                const next = e.target.value as V2GenerationMode;
                setGlobalMode(next);
                if (next === 'OFFICIAL') setGlobalExtraLabs(0);
              }}
              className="select select-xs select-bordered"
            >
              <option value="OFFICIAL">Official Mode (DB Rooms Only)</option>
              <option value="SIMULATION">Simulation Mode (In-Memory Only)</option>
            </select>

            {globalMode === 'SIMULATION' && (
              <label className="flex items-center gap-1.5 text-xs font-semibold">
                <span>Hypothetical +LABs:</span>
                <input
                  type="number"
                  min={0}
                  max={5}
                  value={globalExtraLabs}
                  onChange={(e) => setGlobalExtraLabs(Math.max(0, Math.min(5, Number(e.target.value) || 0)))}
                  className="input input-xs input-bordered w-14"
                />
              </label>
            )}

            <button
              type="button"
              onClick={() => void handleRunGlobalV2()}
              disabled={runningGlobal || globalSemesterIds.length === 0 || !academicYearId}
              className="btn btn-xs btn-primary gap-1 cursor-pointer"
            >
              {runningGlobal ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
              {runningGlobal ? 'Running…' : globalMode === 'SIMULATION' ? 'Run Global Simulation' : 'Generate Official Global'}
            </button>
          </div>
        </div>
        {globalResult && (
          <div
            className="p-3 rounded text-xs flex flex-col gap-1"
            style={{
              background: globalResult.ok ? 'rgba(16,185,129,0.08)' : 'rgba(239,68,68,0.08)',
              border: `1px solid ${globalResult.ok ? 'rgba(16,185,129,0.35)' : 'rgba(239,68,68,0.35)'}`,
            }}
          >
            <div className="font-bold flex items-center gap-2 flex-wrap">
              <span>Status: {globalResult.ok ? 'SUCCESS' : globalResult.outcome}</span>
              <span>| Tag: {globalResult.statusTag}</span>
              <span>| Official LABs: {globalResult.officialLabRoomCount}</span>
              {globalResult.hypotheticalLabRoomCount > 0 && (
                <span>| Hypothetical LABs (in-memory only): +{globalResult.hypotheticalLabRoomCount}</span>
              )}
              <span>| Global Lecturer Conflicts: {globalResult.globalLecturerConflicts}</span>
              <span>| Global Room Conflicts: {globalResult.globalRoomConflicts}</span>
              <span>| {globalResult.durationMs}ms</span>
            </div>
            {!globalResult.ok && globalResult.message && <div>{globalResult.message}</div>}
            {globalResult.ok && (
              <>
                <div className="flex flex-wrap gap-3 text-[11px]" style={{ color: 'var(--text-light)' }}>
                  <span>
                    Total LAB Blocks:{' '}
                    <strong>
                      {globalResult.semesters.reduce(
                        (sum, s) => sum + s.academicSessions.filter((x) => x.meetingType === 'LAB').length,
                        0,
                      )}
                    </strong>
                  </span>
                  <span>
                    P3–P4 Lunch-Spanning LABs:{' '}
                    <strong>
                      {globalResult.semesters.reduce(
                        (sum, s) =>
                          sum +
                          s.academicSessions.filter(
                            (x) => x.meetingType === 'LAB' && x.startPeriodNo === 3 && x.endPeriodNo === 4,
                          ).length,
                        0,
                      )}
                    </strong>
                  </span>
                  <span>
                    Residual LMS/Assignment:{' '}
                    <strong>
                      {globalResult.semesters.reduce((sum, s) => sum + s.residualSessions.length, 0)}
                    </strong>
                  </span>
                  <span>
                    Persistence:{' '}
                    <strong>
                      {globalResult.simulationOnly
                        ? 'SIMULATION_ONLY — NOT PERSISTED / NOT PUBLISHABLE'
                        : 'Persisted Atomically as COMPLETED (Not Auto-Published)'}
                    </strong>
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {globalResult.semesters.map((s) => (
                    <button
                      key={s.semesterId}
                      type="button"
                      onClick={() => handleInspectGlobalSemester(s, globalResult.simulationOnly)}
                      className="btn btn-xs btn-outline gap-1 cursor-pointer"
                    >
                      Inspect Sem {s.semesterNo} ({s.academicSessions.length} acad + {s.residualSessions.length} res)
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Navigation Tabs (Clean Responsive Segmented Bar) */}
      <div
        className="flex items-center gap-1.5 overflow-x-auto p-1.5 rounded-xl"
        style={{ background: 'var(--base-100)', border: '1px solid var(--surface-border)' }}
      >
        {[
          { id: 'config' as const, label: 'Configuration', count: cmrs.length + combinedClasses.length + teachingAssignments.length, icon: <BookOpen size={14} /> },
          { id: 'import' as const, label: 'Excel Import V2', count: null, icon: <FileSpreadsheet size={14} /> },
          { id: 'preview' as const, label: 'Timetable Preview', count: activeSchedules.length, icon: <CalendarDays size={14} /> },
          { id: 'history' as const, label: 'Generation Sessions', count: generationSessions.length, icon: <History size={14} /> },
          { id: 'rooms' as const, label: 'Rooms', count: roomStats.total, icon: <Building2 size={14} /> },
        ].map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className="btn btn-sm gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            style={{
              background: activeTab === tab.id ? 'var(--primary)' : 'transparent',
              color: activeTab === tab.id ? '#fff' : 'var(--text)',
              border: 'none',
              fontWeight: 700,
            }}
          >
            {tab.icon}
            <span>{tab.label}</span>
            {tab.count !== null && (
              <span
                className="badge badge-xs font-bold"
                style={{
                  background: activeTab === tab.id ? 'rgba(255,255,255,0.22)' : 'var(--divider)',
                  color: activeTab === tab.id ? '#fff' : 'var(--text-light)',
                  border: 'none',
                }}
              >
                {tab.count}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* TAB 1: V2 CONFIGURATION */}
      {activeTab === 'config' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 gap-5 items-start">
          {/* 1. CMR Configuration */}
          <section
            className="bg-base-100 p-4 space-y-3"
            style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)' }}
          >
            <div className="flex items-center gap-2 font-bold text-sm" style={{ color: 'var(--accent)' }}>
              <BookOpen size={15} style={{ color: 'var(--primary)' }} /> 1. V2 CMR Configuration ({cmrs.length})
            </div>
            <div className="space-y-2 text-xs">
              <select
                aria-label="CMR Course"
                value={cmrCourseId}
                onChange={(e) => setCmrCourseId(e.target.value)}
                className="select select-xs select-bordered w-full"
              >
                <option value="">Select Course…</option>
                {semesterCourses.map((c) => (
                  <option key={c.courseId} value={c.courseId}>
                    {c.courseCode} — {c.courseName}
                  </option>
                ))}
              </select>
              <div className="grid grid-cols-2 gap-2">
                <select
                  aria-label="CMR Meeting Type"
                  value={cmrMeetingType}
                  onChange={(e) => {
                    const mt = e.target.value as V2MeetingType;
                    setCmrMeetingType(mt);
                    if (mt !== 'LECTURE') setCmrCombinedEligible(false);
                  }}
                  className="select select-xs select-bordered w-full"
                >
                  <option value="LECTURE">LECTURE</option>
                  <option value="LAB">LAB</option>
                  <option value="PRACTICAL">PRACTICAL</option>
                  <option value="LISTENING">LISTENING</option>
                </select>
                <select
                  aria-label="CMR Section Override"
                  value={cmrSectionId}
                  onChange={(e) => setCmrSectionId(e.target.value)}
                  className="select select-xs select-bordered w-full"
                >
                  <option value="">All Sections</option>
                  {(refData?.sections ?? []).map((s) => (
                    <option key={s.sectionId} value={s.sectionId}>
                      Section {s.sectionName}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <input
                  type="number"
                  min={1}
                  max={12}
                  value={cmrTotalPeriods}
                  onChange={(e) => setCmrTotalPeriods(e.target.value)}
                  placeholder="Total Periods"
                  aria-label="Total Weekly Periods"
                  className="input input-xs input-bordered w-full"
                />
                <input
                  type="number"
                  min={1}
                  max={5}
                  value={cmrFreq}
                  onChange={(e) => setCmrFreq(e.target.value)}
                  placeholder="Sessions (opt)"
                  aria-label="Weekly Session Frequency"
                  className="input input-xs input-bordered w-full"
                />
                <input
                  type="number"
                  min={1}
                  max={2}
                  value={cmrPps}
                  onChange={(e) => setCmrPps(e.target.value)}
                  placeholder="Periods/Sess (opt)"
                  aria-label="Periods Per Session"
                  className="input input-xs input-bordered w-full"
                />
              </div>
              {cmrMeetingType === 'LECTURE' && (
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={cmrCombinedEligible}
                    onChange={(e) => setCmrCombinedEligible(e.target.checked)}
                    className="checkbox checkbox-xs"
                  />
                  <span>Combined Class Eligible (LECTURE only)</span>
                </label>
              )}
              <button
                type="button"
                onClick={() => void handleSaveCmr()}
                disabled={savingCmr}
                className="btn btn-xs w-full gap-1 border-none text-white cursor-pointer"
                style={{ background: 'var(--primary)' }}
              >
                <Plus size={12} /> {savingCmr ? 'Saving…' : 'Save V2 CMR'}
              </button>
            </div>
            <div className="max-h-72 overflow-y-auto space-y-1.5 pt-1">
              {cmrs.length === 0 ? (
                <div className="text-xs text-center py-4" style={{ color: 'var(--text-lighter)' }}>
                  No V2 CMRs configured for this semester yet.
                </div>
              ) : (
                cmrs.map((c) => (
                  <div
                    key={c._id}
                    className="p-2 flex items-center justify-between gap-2 text-xs"
                    style={{ background: 'var(--divider)', borderRadius: 'var(--radius-sm)' }}
                  >
                    <div className="min-w-0">
                      <div className="font-bold truncate" style={{ color: 'var(--accent)' }}>
                        {c.courseCode}{c.courseName && c.courseName !== c.courseCode ? ` — ${c.courseName}` : ''} · {c.meetingType} {c.sectionName ? `(Sec ${c.sectionName})` : ''}
                      </div>
                      <div style={{ color: 'var(--text-light)' }}>
                        Total {c.totalWeeklyPeriods}p →{' '}
                        {c.resolvedDistribution.map((s) => `${s.sessionsPerWeek}×${s.periodsPerSession}p`).join(' + ')}{' '}
                        [{c.distributionSource}] · {c.roomTypeRequirement}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleDeleteCmr(c._id)}
                      className="btn btn-ghost btn-xs btn-circle text-error"
                      title="Delete V2 CMR"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))
              )}
            </div>
          </section>

          {/* 2. Combined Class Configuration */}
          <section
            className="bg-base-100 p-4 space-y-3"
            style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)' }}
          >
            <div className="flex items-center gap-2 font-bold text-sm" style={{ color: 'var(--accent)' }}>
              <Blocks size={15} style={{ color: 'var(--primary)' }} /> 2. V2 Combined Classes — LECTURE Only ({combinedClasses.length})
            </div>
            <div className="space-y-2 text-xs">
              <select
                aria-label="Combined Class Course"
                value={ccCourseId}
                onChange={(e) => setCcCourseId(e.target.value)}
                className="select select-xs select-bordered w-full"
              >
                <option value="">Select Course…</option>
                {semesterCourses.map((c) => (
                  <option key={c.courseId} value={c.courseId}>
                    {c.courseCode} — {c.courseName}
                  </option>
                ))}
              </select>
              <div>
                <div className="font-semibold mb-1" style={{ color: 'var(--text-light)' }}>
                  Participating Sections (select 2+):
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {(refData?.sections ?? []).map((sec) => (
                    <label
                      key={sec.sectionId}
                      className="flex items-center gap-1 px-2 py-1 rounded cursor-pointer"
                      style={{ background: 'var(--divider)', border: '1px solid var(--surface-border)' }}
                    >
                      <input
                        type="checkbox"
                        checked={ccSectionIds.includes(sec.sectionId)}
                        onChange={() => setCcSectionIds((prev) => toggleId(prev, sec.sectionId))}
                        className="checkbox checkbox-xs"
                      />
                      <span>{sec.sectionName}</span>
                    </label>
                  ))}
                </div>
              </div>
              <LecturerMultiPicker
                label="Assigned Lecturers"
                hint="Multiple co-teachers allowed; weekly CMR periods are never split."
                staff={refData?.staff ?? []}
                selectedIds={ccStaffIds}
                onChange={setCcStaffIds}
              />
              <button
                type="button"
                onClick={() => void handleSaveCombinedClass()}
                disabled={savingCc}
                className="btn btn-xs w-full gap-1 border-none text-white cursor-pointer"
                style={{ background: 'var(--primary)' }}
              >
                <Plus size={12} /> {savingCc ? 'Saving…' : 'Add V2 Combined Lecture'}
              </button>
            </div>
            <div className="max-h-60 overflow-y-auto space-y-1.5 pt-1">
              {electiveBlocks.length > 0 && (
                <div className="space-y-1.5 pb-2 mb-2 border-b" style={{ borderColor: 'var(--surface-border)' }}>
                  <div className="text-[11px] font-bold" style={{ color: '#7c3aed' }}>
                    Approved Elective Blocks ({electiveBlocks.length}) — Shared Time Slots
                  </div>
                  {electiveBlocks.map((eb) => (
                    <div
                      key={eb._id}
                      className="p-2 text-xs rounded"
                      style={{ background: 'rgba(139,92,246,0.09)', border: '1px solid rgba(139,92,246,0.3)' }}
                    >
                      <div className="font-bold" style={{ color: '#6d28d9' }}>
                        {eb.name} ({eb.requiredPeriods} periods · Sec {eb.sectionNames.join(', ')})
                      </div>
                      <ul className="mt-1 space-y-0.5 text-[11px]" style={{ color: 'var(--text)' }}>
                        {eb.alternatives.map((alt) => (
                          <li key={alt.courseId}>
                            • {alt.courseCode} — {alt.courseName}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              )}
              {combinedClasses.length === 0 ? (
                <div className="text-xs text-center py-4" style={{ color: 'var(--text-lighter)' }}>
                  No V2 Combined Lectures configured yet.
                </div>
              ) : (
                combinedClasses.map((cc) => (
                  <div
                    key={cc._id}
                    className="p-2 flex items-center justify-between gap-2 text-xs"
                    style={{ background: 'var(--divider)', borderRadius: 'var(--radius-sm)' }}
                  >
                    <div className="min-w-0">
                      <div className="font-bold truncate" style={{ color: 'var(--accent)' }}>
                        {cc.courseCode}{cc.courseName && cc.courseName !== cc.courseCode ? ` — ${cc.courseName}` : ''} · {cc.sectionNames.join('+')} (LECTURE)
                      </div>
                      <div className="truncate" style={{ color: 'var(--text-light)' }}>
                        Lecturers: {cc.staffNames.join(', ')}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleDeleteCombinedClass(cc._id)}
                      className="btn btn-ghost btn-xs btn-circle text-error"
                      title="Delete V2 Combined Class"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))
              )}
            </div>
          </section>

          {/* 3. Teaching Assignment Configuration (Phase 2.3 Rules A/B/C/D/E) */}
          <section
            className="bg-base-100 p-4 space-y-3"
            style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)' }}
          >
            <div className="flex items-center gap-2 font-bold text-sm" style={{ color: 'var(--accent)' }}>
              <Users size={15} style={{ color: 'var(--primary)' }} /> 3. V2 Teaching Assignments ({teachingAssignments.length})
            </div>
            <div className="text-[11px]" style={{ color: 'var(--text-light)' }}>
              Rule B (Auto/Explicit section ownership) &amp; Rule C (Physics Lecture/Practical). Weekly CMR periods are NEVER multiplied.
            </div>
            <div className="space-y-2 text-xs">
              <select
                aria-label="Assignment Course"
                value={taCourseId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setTaCourseId(nextId);
                  const found = semesterCourses.find((c) => c.courseId === nextId);
                  if (found && isConfirmedPhysicsCourse(found.courseId, found.courseCode)) {
                    setTaMode('COMPONENT_OWNERSHIP');
                  } else if (taMode === 'COMPONENT_OWNERSHIP') {
                    setTaMode('AUTO_DISTRIBUTED');
                  }
                }}
                className="select select-xs select-bordered w-full"
              >
                <option value="">Select Course…</option>
                {semesterCourses.map((c) => (
                  <option key={c.courseId} value={c.courseId}>
                    {c.courseCode} — {c.courseName}
                  </option>
                ))}
              </select>

              <select
                aria-label="Assignment Mode"
                value={taMode}
                onChange={(e) => setTaMode(e.target.value as V2AssignmentMode)}
                className="select select-xs select-bordered w-full"
              >
                <option value="AUTO_DISTRIBUTED">Auto Section Distribution (Rule B: A / B+C / A,B,C)</option>
                <option value="SECTION_OWNERSHIP">Explicit Section Ownership (Assign per Section)</option>
                {isSelectedTaPhysics && (
                  <option value="COMPONENT_OWNERSHIP">Physics Component Ownership (LECTURE / PRACTICAL)</option>
                )}
              </select>

              <div>
                <div className="font-semibold mb-1" style={{ color: 'var(--text-light)' }}>
                  Sections:
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {(refData?.sections ?? []).map((sec) => (
                    <label
                      key={sec.sectionId}
                      className="flex items-center gap-1 px-2 py-1 rounded cursor-pointer"
                      style={{ background: 'var(--divider)', border: '1px solid var(--surface-border)' }}
                    >
                      <input
                        type="checkbox"
                        checked={taSectionIds.includes(sec.sectionId)}
                        onChange={() => setTaSectionIds((prev) => toggleId(prev, sec.sectionId))}
                        className="checkbox checkbox-xs"
                      />
                      <span>{sec.sectionName}</span>
                    </label>
                  ))}
                </div>
              </div>

              {taMode === 'COMPONENT_OWNERSHIP' ? (
                <div className="space-y-1.5">
                  <div>
                    <div className="font-semibold mb-0.5" style={{ color: 'var(--text-light)' }}>
                      Physics LECTURE Lecturer:
                    </div>
                    <select
                      aria-label="Physics Lecture Lecturer"
                      value={taPhysicsLectureStaffId}
                      onChange={(e) => setTaPhysicsLectureStaffId(e.target.value)}
                      className="select select-xs select-bordered w-full"
                    >
                      <option value="">Select LECTURE Lecturer…</option>
                      {(refData?.staff ?? []).map((st) => (
                        <option key={st.staffId} value={st.staffId}>
                          {st.staffName} ({st.staffNo})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <div className="font-semibold mb-0.5" style={{ color: 'var(--text-light)' }}>
                      Physics PRACTICAL Lecturer:
                    </div>
                    <select
                      aria-label="Physics Practical Lecturer"
                      value={taPhysicsPracticalStaffId}
                      onChange={(e) => setTaPhysicsPracticalStaffId(e.target.value)}
                      className="select select-xs select-bordered w-full"
                    >
                      <option value="">Select PRACTICAL Lecturer…</option>
                      {(refData?.staff ?? []).map((st) => (
                        <option key={st.staffId} value={st.staffId}>
                          {st.staffName} ({st.staffNo})
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              ) : taMode === 'SECTION_OWNERSHIP' ? (
                <div className="space-y-1.5">
                  <div className="font-semibold" style={{ color: 'var(--text-light)' }}>
                    Explicit Section-to-Lecturer Mapping:
                  </div>
                  {taSectionIds.length === 0 ? (
                    <div className="text-[11px]" style={{ color: 'var(--text-lighter)' }}>
                      Select sections above to map lecturers.
                    </div>
                  ) : (
                    taSectionIds.map((sid) => {
                      const secName = (refData?.sections ?? []).find((s) => s.sectionId === sid)?.sectionName ?? sid;
                      return (
                        <div key={sid} className="flex items-center gap-2">
                          <span className="font-bold w-12">Sec {secName}:</span>
                          <select
                            aria-label={`Lecturer for Section ${secName}`}
                            value={taExplicitSectionMap[sid] ?? ''}
                            onChange={(e) =>
                              setTaExplicitSectionMap((prev) => ({ ...prev, [sid]: e.target.value }))
                            }
                            className="select select-xs select-bordered flex-1"
                          >
                            <option value="">Select Lecturer…</option>
                            {(refData?.staff ?? []).map((st) => (
                              <option key={st.staffId} value={st.staffId}>
                                {st.staffName} ({st.staffNo})
                              </option>
                            ))}
                          </select>
                        </div>
                      );
                    })
                  )}
                </div>
              ) : (
                <LecturerMultiPicker
                  label="Lecturers for Auto-Distribution"
                  hint="Click to select 1–3 lecturers (automatically distributed across sections)."
                  staff={refData?.staff ?? []}
                  selectedIds={taStaffIds}
                  onChange={setTaStaffIds}
                  maxSelect={3}
                />
              )}

              {/* Live Proposed Mapping, Workload Credit & Validation Preview */}
              {taLivePreview && (
                <div
                  className="p-2 rounded text-[11px] space-y-1"
                  style={{
                    background: taLivePreview.ok ? 'rgba(16,185,129,0.08)' : 'rgba(220,38,38,0.08)',
                    border: `1px solid ${taLivePreview.ok ? 'rgba(16,185,129,0.35)' : 'rgba(220,38,38,0.35)'}`,
                  }}
                >
                  <div className="font-bold" style={{ color: taLivePreview.ok ? '#059669' : '#dc2626' }}>
                    {taLivePreview.ok ? 'Proposed Assignment Preview' : 'Validation Required'} ({taLivePreview.totalPeriods}p/sec)
                  </div>
                  {taLivePreview.summaryLines.map((line, i) => (
                    <div key={i}>{line}</div>
                  ))}
                  {taLivePreview.workloadCredits.length > 0 && (
                    <div className="pt-0.5" style={{ color: 'var(--text-light)' }}>
                      Workload:{' '}
                      {taLivePreview.workloadCredits
                        .map((w) => `${w.staffName}: ${formatRational(w.workloadPeriods)}p`)
                        .join(' · ')}
                    </div>
                  )}
                  {taLivePreview.issues.map((iss, i) => (
                    <div key={i} style={{ color: '#dc2626' }}>
                      • {iss.message}
                    </div>
                  ))}
                </div>
              )}

              <button
                type="button"
                onClick={() => void handleSaveTeachingAssignment()}
                disabled={savingTa || (taLivePreview !== null && !taLivePreview.ok)}
                className="btn btn-xs w-full gap-1 border-none text-white cursor-pointer"
                style={{ background: 'var(--primary)' }}
              >
                <Plus size={12} /> {savingTa ? 'Saving…' : 'Save V2 Teaching Assignment'}
              </button>
            </div>
            <div className="max-h-60 overflow-y-auto space-y-1.5 pt-1">
              {teachingAssignments.length === 0 ? (
                <div className="text-xs text-center py-4" style={{ color: 'var(--text-lighter)' }}>
                  No V2 Teaching Assignments configured yet.
                </div>
              ) : (
                teachingAssignments.map((ta) => (
                  <div
                    key={ta._id}
                    className="p-2 flex items-center justify-between gap-2 text-xs"
                    style={{ background: 'var(--divider)', borderRadius: 'var(--radius-sm)' }}
                  >
                    <div className="min-w-0">
                      <div className="font-bold truncate" style={{ color: 'var(--accent)' }}>
                        {ta.courseCode}{ta.courseName && ta.courseName !== ta.courseCode ? ` — ${ta.courseName}` : ''} · Sec {ta.sectionName}
                      </div>
                      <div className="truncate" style={{ color: 'var(--text-light)' }}>
                        {ta.componentAssignments
                          ? Object.entries(ta.componentAssignments)
                              .map(([mt, v]) => `${mt}: ${v?.staffNames.join(', ')}`)
                              .join(' | ')
                          : ta.staffNames.join(', ')}
                      </div>
                      {ta.assignmentMode && (
                        <div className="text-[10px]" style={{ color: 'var(--text-lighter)' }}>
                          {getAssignmentModeLabel(ta.assignmentMode)}
                          {ta.workloadCredits && ta.workloadCredits.length > 0
                            ? ` · ${ta.workloadCredits.map((w) => `${w.staffName}: ${formatRational(w.workloadPeriods)}p`).join(', ')}`
                            : ''}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleDeleteTeachingAssignment(ta._id)}
                      className="btn btn-ghost btn-xs btn-circle text-error"
                      title="Delete V2 Assignment"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      )}

      {/* TAB 1B: EXCEL IMPORT V2 (CLEAN 3-STEP PREVIEW & VALIDATION) */}
      {activeTab === 'import' && (
        <div className="space-y-4">
          <section
            className="bg-base-100 p-5 space-y-5"
            style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)' }}
          >
            {/* Header + Supported Feature Pills */}
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div className="flex items-center gap-2 font-bold text-base" style={{ color: 'var(--accent)' }}>
                  <FileSpreadsheet size={18} style={{ color: 'var(--primary)' }} />
                  V2 Flexible CMR Excel Import
                </div>
                <span
                  className="badge badge-sm font-semibold"
                  style={{ background: 'rgba(16,185,129,0.12)', color: '#059669', border: 'none' }}
                >
                  Non-Destructive (Existing V2 CMRs Preserved)
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5 text-[11px]">
                {[
                  'V2 Native: Total Weekly Periods Only (Recommended)',
                  'Legacy V1 PPS×SPW Optional',
                  'Continuation & Merged Rows',
                  'PRATICAL → PRACTICAL Normalization',
                  'Strict 2p Consecutive LAB Validation',
                ].map((tag) => (
                  <span
                    key={tag}
                    className="px-2 py-0.5 rounded-full font-medium"
                    style={{ background: 'var(--divider)', color: 'var(--text-light)' }}
                  >
                    {tag}
                  </span>
                ))}
              </div>
            </div>

            {/* Step 1 & Step 2 Responsive Two-Column Control Panel */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
              {/* Step 1: File Upload Dropzone */}
              <div
                className="lg:col-span-7 p-4 rounded-xl flex flex-col justify-between gap-3"
                style={{
                  background: 'var(--surface-soft)',
                  border: '1.5px dashed var(--surface-border)',
                }}
              >
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div>
                    <div className="text-xs font-bold uppercase tracking-wide" style={{ color: 'var(--primary)' }}>
                      Step 1 · Select Curriculum Workbook
                    </div>
                    <div className="text-xs mt-0.5" style={{ color: 'var(--text-light)' }}>
                      Upload an <code>.xlsx</code> or <code>.xls</code> file with <strong>Total Weekly Periods</strong> (<code>PPS×SPW</code> is optional).
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {importFile && (
                      <span
                        className="badge badge-xs font-mono shrink-0"
                        style={{ background: 'rgba(40,114,161,0.12)', color: 'var(--primary)', border: 'none' }}
                      >
                        {(importFile.size / 1024).toFixed(1)} KB
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => setShowSamplePreview(true)}
                      className="btn btn-xs btn-outline gap-1 cursor-pointer shrink-0"
                    >
                      <Eye size={12} /> Preview &amp; Download Sample
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <input
                    type="file"
                    accept=".xlsx,.xls"
                    aria-label="V2 Excel Import File"
                    onChange={(e) => {
                      setImportFile(e.target.files?.[0] ?? null);
                      setImportPreview(null);
                      setImportCourseMappings({});
                      setImportRowFilter('ALL');
                    }}
                    className="file-input file-input-sm file-input-bordered flex-1 min-w-[200px]"
                  />
                  <button
                    type="button"
                    onClick={() => void handlePreviewExcelImport()}
                    disabled={!importFile || previewingImport}
                    className="btn btn-sm gap-1.5 border-none text-white cursor-pointer shrink-0"
                    style={{ background: 'var(--primary)', fontWeight: 700 }}
                  >
                    {previewingImport ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
                    Preview &amp; Validate
                  </button>
                </div>
              </div>

              {/* Step 2: Import Policy & Commit Action */}
              <div
                className="lg:col-span-5 p-4 rounded-xl flex flex-col justify-between gap-3"
                style={{
                  background: 'var(--surface-soft)',
                  border: '1px solid var(--surface-border)',
                }}
              >
                <div className="space-y-2.5">
                  <div className="text-xs font-bold uppercase tracking-wide" style={{ color: 'var(--accent)' }}>
                    Step 2 · Conflict Policy &amp; Commit
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="v2-conflict-policy" className="text-xs font-semibold" style={{ color: 'var(--text-light)' }}>
                      Existing CMRs:
                    </label>
                    <select
                      id="v2-conflict-policy"
                      aria-label="Conflict Policy"
                      value={importConflictPolicy}
                      onChange={(e) => setImportConflictPolicy(e.target.value as 'skip' | 'overwrite')}
                      className="select select-xs select-bordered w-48"
                    >
                      <option value="skip">Skip Existing</option>
                      <option value="overwrite">Overwrite Existing</option>
                    </select>
                  </div>
                  <label className="flex items-center justify-between gap-2 text-xs cursor-pointer pt-0.5">
                    <span style={{ color: 'var(--text)' }}>Allow partial import (skip error rows)</span>
                    <input
                      type="checkbox"
                      checked={importAllowPartial}
                      onChange={(e) => setImportAllowPartial(e.target.checked)}
                      className="toggle toggle-xs toggle-primary"
                    />
                  </label>
                  <div
                    className="p-2.5 rounded-lg text-[11px] leading-relaxed space-y-1"
                    style={{ background: 'var(--divider)', color: 'var(--text-light)' }}
                  >
                    <div>
                      <strong>• Skip Existing:</strong> DB ထဲမှာ ရှိပြီးသား Course CMR ကို မပြောင်းလဲဘဲ ကျော်သွားပြီး အသစ်များကိုသာ ထည့်သွင်းမည်။
                    </div>
                    <div>
                      <strong>• Overwrite Existing:</strong> ရှိပြီးသား CMR ကို Excel အသစ်ပါ period/lecturer အချက်အလက်ဖြင့် အစားထိုး ပြင်ဆင်မည်။
                    </div>
                    <div>
                      <strong>• Partial Import:</strong> ဖွင့်ထားပါက error ရှိသော row များကို ကျော်ပြီး မှန်ကန်သော row များကိုသာ သိမ်းမည်။
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => void handleCommitExcelImport()}
                  disabled={!importPreview || committingImport || (importPreview.hasAnyError && !importAllowPartial)}
                  className="btn btn-sm w-full gap-1.5 border-none text-white cursor-pointer"
                  style={{
                    background:
                      !importPreview || (importPreview.hasAnyError && !importAllowPartial) ? '#94a3b8' : '#059669',
                    fontWeight: 700,
                  }}
                >
                  {committingImport ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                  {importPreview ? 'Commit V2 Import to Clone DB' : 'Preview File First to Enable Commit'}
                </button>
              </div>
            </div>

            {/* Step 3: Validation Summary Cards, Catalog Reconciliation & Filterable Table */}
            {importPreview && (
              <div className="space-y-4 pt-2 border-t" style={{ borderColor: 'var(--surface-border)' }}>
                {/* KPI Summary Cards */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div className="p-3 rounded-lg" style={{ background: 'rgba(40,114,161,0.08)', border: '1px solid rgba(40,114,161,0.2)' }}>
                    <div className="text-[10px] font-bold uppercase" style={{ color: 'var(--text-light)' }}>Detected Format</div>
                    <div className="text-sm font-extrabold mt-0.5 truncate" style={{ color: 'var(--primary)' }}>
                      {importPreview.detectedFormat}
                    </div>
                  </div>
                  <div className="p-3 rounded-lg" style={{ background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.22)' }}>
                    <div className="text-[10px] font-bold uppercase" style={{ color: 'var(--text-light)' }}>Valid Rows</div>
                    <div className="text-lg font-extrabold mt-0.5" style={{ color: '#059669' }}>
                      {importPreview.validRowCount}
                    </div>
                  </div>
                  <div
                    className="p-3 rounded-lg"
                    style={{
                      background: importPreview.errorRowCount > 0 ? 'rgba(220,38,38,0.08)' : 'var(--divider)',
                      border: `1px solid ${importPreview.errorRowCount > 0 ? 'rgba(220,38,38,0.25)' : 'var(--surface-border)'}`,
                    }}
                  >
                    <div className="text-[10px] font-bold uppercase" style={{ color: 'var(--text-light)' }}>Error Rows</div>
                    <div className="text-lg font-extrabold mt-0.5" style={{ color: importPreview.errorRowCount > 0 ? '#dc2626' : 'var(--text)' }}>
                      {importPreview.errorRowCount}
                    </div>
                  </div>
                  <div className="p-3 rounded-lg" style={{ background: 'rgba(139,92,246,0.08)', border: '1px solid rgba(139,92,246,0.22)' }}>
                    <div className="text-[10px] font-bold uppercase" style={{ color: 'var(--text-light)' }}>Aggregated CMRs</div>
                    <div className="text-sm font-extrabold mt-0.5" style={{ color: '#7c3aed' }}>
                      {importPreview.validAggCount} valid · {importPreview.invalidAggCount} invalid
                    </div>
                  </div>
                </div>

                {/* Actionable Catalog Reconciliation Panel */}
                {importPreview.aggregatedCmrs.some((a) => (a.catalogCandidates?.length ?? 0) > 0 || a.errors.some((e) => e.code === 'AMBIGUOUS_COURSE_CODE' || e.code === 'UNRESOLVED_COURSE_CODE')) && (
                  <div
                    className="p-3.5 space-y-2 text-xs rounded-xl"
                    style={{
                      background: 'rgba(217,119,6,0.08)',
                      border: '1.5px solid rgba(217,119,6,0.35)',
                    }}
                  >
                    <div className="font-bold flex items-center gap-1.5" style={{ color: '#b45309' }}>
                      <AlertTriangle size={14} /> Catalog Reconciliation Required (Explicit Admin Mapping — Never Auto-Applied)
                    </div>
                    {importPreview.aggregatedCmrs
                      .filter((a) => a.errors.some((e) => e.code === 'AMBIGUOUS_COURSE_CODE' || e.code === 'UNRESOLVED_COURSE_CODE'))
                      .map((agg) => {
                        const srcCode = (agg.sourceCourseCode ?? agg.courseCode).toUpperCase();
                        return (
                          <div key={agg.key} className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg bg-base-100 border" style={{ borderColor: 'var(--surface-border)' }}>
                            <div className="min-w-0">
                              <span className="font-bold font-mono">{srcCode}</span> (Row {agg.sourceRows.join(', ')}, Sem {agg.semesterNo}):{' '}
                              <span style={{ color: '#dc2626' }}>
                                {agg.errors.map((e) => e.message).join('; ')}
                              </span>
                            </div>
                            {(agg.catalogCandidates?.length ?? 0) > 0 && (
                              <select
                                aria-label={`Map course ${srcCode}`}
                                value={importCourseMappings[srcCode] ?? ''}
                                onChange={(e) => {
                                  const next = { ...importCourseMappings };
                                  if (e.target.value) next[srcCode] = e.target.value;
                                  else delete next[srcCode];
                                  setImportCourseMappings(next);
                                  void handlePreviewExcelImport(next);
                                }}
                                className="select select-xs select-bordered"
                              >
                                <option value="">Do not map (keep unresolved)</option>
                                {agg.catalogCandidates?.map((cand) => (
                                  <option key={cand.courseId} value={cand.courseId}>
                                    Map to {cand.courseCode} — {cand.courseName} (Sem {cand.semesterNo})
                                  </option>
                                ))}
                              </select>
                            )}
                          </div>
                        );
                      })}
                  </div>
                )}

                {/* Filter Bar + Sticky-Header Preview Table */}
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="text-xs" style={{ color: 'var(--text-light)' }}>
                    Continuation: <strong>{importPreview.continuationRowCount}</strong> · Blank Separators:{' '}
                    <strong>{importPreview.blankSeparatorCount}</strong>
                    {typeof importPreview.totalGhostCellsSuppressed === 'number' && importPreview.totalGhostCellsSuppressed > 0
                      ? ` · Ghost Cells Suppressed: ${importPreview.totalGhostCellsSuppressed}`
                      : ''}
                  </div>
                  <div className="flex items-center gap-1">
                    {(['ALL', 'VALID', 'ERROR'] as const).map((f) => (
                      <button
                        key={f}
                        type="button"
                        onClick={() => setImportRowFilter(f)}
                        className="btn btn-xs cursor-pointer"
                        style={{
                          background: importRowFilter === f ? 'var(--primary)' : 'var(--divider)',
                          color: importRowFilter === f ? '#fff' : 'var(--text)',
                          border: 'none',
                        }}
                      >
                        {f === 'ALL' ? 'All Rows' : f === 'VALID' ? `Valid (${importPreview.validRowCount})` : `Errors (${importPreview.errorRowCount})`}
                      </button>
                    ))}
                  </div>
                </div>

                {(() => {
                  const visibleImportRows = importPreview.rows
                    .filter((r) => !r.isBlankSeparator && !r.isMergedPadding)
                    .filter((r) => importRowFilter === 'ALL' || r.status === importRowFilter);
                  const hasLegacyPpsSpw = importPreview.rows.some((r) => r.sourcePps !== null && r.sourceSpw !== null);
                  return (
                    <div className="overflow-x-auto max-h-96 rounded-xl" style={{ border: '1px solid var(--surface-border)' }}>
                      <table className="table table-xs table-pin-rows w-full" style={{ fontSize: 11.5 }}>
                        <thead>
                          <tr style={{ background: 'var(--divider)', color: 'var(--accent)' }}>
                            <th>Row</th>
                            <th>Course</th>
                            <th>Sem</th>
                            <th>Type</th>
                            <th>Sections</th>
                            <th>Comb.</th>
                            {hasLegacyPpsSpw && <th>PPS×SPW (opt)</th>}
                            <th>Total Periods</th>
                            <th>Lecturers</th>
                            <th>Status / Errors</th>
                          </tr>
                        </thead>
                        <tbody>
                          {visibleImportRows.map((r) => (
                            <tr key={r.rowNumber}>
                              <td className="font-mono text-[10px]">
                                {r.rowNumber}
                                {r.isContinuation && (
                                  <span className="ml-1 badge badge-xs badge-ghost">cont</span>
                                )}
                              </td>
                              <td className="font-bold font-mono">{r.courseCode || '—'}</td>
                              <td>{r.semesterNo ?? '—'}</td>
                              <td>{r.meetingType ?? r.meetingTypeRaw ?? '—'}</td>
                              <td>{r.sectionScope.join(', ') || '—'}</td>
                              <td>{r.combined ? 'YES' : '—'}</td>
                              {hasLegacyPpsSpw && (
                                <td>{r.sourcePps && r.sourceSpw ? `${r.sourcePps}×${r.sourceSpw}` : '—'}</td>
                              )}
                              <td className="font-bold">{r.calculatedTotalPeriods ?? '—'}</td>
                              <td className="max-w-[200px] truncate" title={r.assignedLecturersRaw}>
                                {r.assignedLecturersRaw || '—'}
                              </td>
                              <td>
                                {r.status === 'VALID' ? (
                                  <span className="badge badge-xs font-bold" style={{ background: 'rgba(16,185,129,0.14)', color: '#059669', border: 'none' }}>
                                    VALID
                                  </span>
                                ) : (
                                  <span className="text-error font-semibold">
                                    {r.errors.map((e) => e.message).join('; ')}
                                  </span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  );
                })()}
              </div>
            )}
          </section>

          {/* Sample Excel Preview Modal (Preview before Downloading) */}
          {showSamplePreview && (
            <div
              role="dialog"
              aria-modal="true"
              aria-label="V2 Sample Excel Preview"
              className="fixed inset-0 z-50 flex items-center justify-center p-4"
              style={{ background: 'rgba(15,23,42,0.55)', backdropFilter: 'blur(4px)' }}
              onClick={() => setShowSamplePreview(false)}
            >
              <div
                className="bg-base-100 p-5 w-full max-w-4xl max-h-[85vh] flex flex-col gap-4"
                style={{
                  borderRadius: 'var(--radius-lg)',
                  border: '1px solid var(--surface-border)',
                  boxShadow: '0 24px 60px rgba(0,0,0,0.28)',
                }}
                onClick={(e) => e.stopPropagation()}
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="text-base font-extrabold flex items-center gap-2" style={{ color: 'var(--accent)' }}>
                      <FileSpreadsheet size={18} style={{ color: 'var(--primary)' }} />
                      V2 Sample Curriculum Excel Preview
                    </div>
                    <div className="text-xs mt-0.5" style={{ color: 'var(--text-light)' }}>
                      V2 Native Format uses <strong>Total Weekly Periods</strong> only (<code>PPS×SPW</code> is optional for legacy V1 workbooks).
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label="Close sample preview"
                    onClick={() => setShowSamplePreview(false)}
                    className="btn btn-xs btn-ghost btn-circle"
                  >
                    <X size={15} />
                  </button>
                </div>

                <div className="overflow-auto flex-1 rounded-xl" style={{ border: '1px solid var(--surface-border)' }}>
                  <table className="table table-xs w-full" style={{ fontSize: 11.5 }}>
                    <thead>
                      <tr style={{ background: '#1e3a5f', color: '#fff' }}>
                        {V2_SAMPLE_EXCEL_HEADERS.map((h) => (
                          <th key={h} className="whitespace-nowrap font-bold">
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {V2_SAMPLE_EXCEL_ROWS.map((row, rIdx) => (
                        <tr key={rIdx}>
                          {row.map((cell, cIdx) => (
                            <td
                              key={cIdx}
                              className={cIdx === 1 ? 'font-bold font-mono' : cIdx === 6 ? 'font-bold text-center' : ''}
                            >
                              {cell}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="flex items-center justify-between flex-wrap gap-2 pt-1">
                  <span className="text-xs font-mono" style={{ color: 'var(--text-lighter)' }}>
                    uniconnect-v2-sample-curriculum-template.xlsx · {V2_SAMPLE_EXCEL_ROWS.length} sample rows
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowSamplePreview(false)}
                      className="btn btn-xs btn-ghost"
                    >
                      Close
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void downloadV2SampleExcel().then((name) => {
                          toast.success(`Downloaded ${name}`);
                          setShowSamplePreview(false);
                        });
                      }}
                      className="btn btn-xs gap-1.5 border-none text-white cursor-pointer"
                      style={{ background: '#059669', fontWeight: 700 }}
                    >
                      <Download size={13} /> Download Sample Excel (.xlsx)
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: TIMETABLE PREVIEW, VALIDATION & EXCEL EXPORT */}
      {activeTab === 'preview' && (
        <div className="space-y-4">
          {!activeGeneration ? (
            <div
              className="bg-base-100 p-10 text-center text-sm"
              style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', color: 'var(--text-lighter)' }}
            >
              No V2 timetable selected. Click <strong>Generate Timetable V2</strong> or load one from V2 History.
            </div>
          ) : (
            <>
              {/* Term Multi-Semester Switcher Bar (when opened from a Term Session in History) */}
              {activeTermView && (
                <div
                  className="bg-base-100 p-3.5 flex items-center justify-between flex-wrap gap-3"
                  style={{
                    borderRadius: 'var(--radius-lg)',
                    border: '1.5px solid var(--primary)',
                    background: 'rgba(40,114,161,0.05)',
                  }}
                >
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-extrabold" style={{ color: 'var(--accent)' }}>
                      Term Session: {activeTermView.academicYearLabel}
                    </span>
                    <span className="badge badge-xs font-semibold" style={{ background: 'rgba(40,114,161,0.14)', color: 'var(--primary)', border: 'none' }}>
                      {activeTermView.semesters.length} Semester{activeTermView.semesters.length !== 1 ? 's' : ''}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {activeTermView.semesters.map((entry) => {
                      const isCurrent = activeGeneration.generationId === entry.generation.generationId;
                      return (
                        <button
                          key={entry.generation.generationId}
                          type="button"
                          onClick={() => {
                            setSemesterId(entry.generation.semesterId);
                            setActiveGeneration(entry.generation);
                            setActiveSchedules(entry.schedules);
                            setActiveValidation(entry.generation.validationReport);
                            setPreviewSectionFilter('ALL');
                            setPreviewDayFilter('ALL');
                          }}
                          className="btn btn-xs cursor-pointer"
                          style={{
                            background: isCurrent ? 'var(--primary)' : 'var(--base-100)',
                            color: isCurrent ? '#fff' : 'var(--text)',
                            border: '1px solid var(--surface-border)',
                            fontWeight: 700,
                          }}
                        >
                          Semester {entry.generation.semesterNo} ({entry.schedules.length})
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      onClick={() => setActiveTermView(null)}
                      className="btn btn-xs btn-ghost"
                      title="Close Term Session Bar"
                    >
                      <X size={13} />
                    </button>
                  </div>
                </div>
              )}

              {previewIsSimulation && (
                <div
                  className="p-3 rounded text-xs font-bold flex items-center gap-2"
                  style={{
                    background: 'rgba(245,158,11,0.14)',
                    border: '1.5px solid rgba(245,158,11,0.5)',
                    color: '#b45309',
                  }}
                >
                  <AlertTriangle size={15} />
                  SIMULATION_ONLY — NOT PERSISTED / NOT PUBLISHABLE. Hypothetical rooms (SIM-LAB-*) are in-memory only and cannot be published or saved as official timetables.
                </div>
              )}

              {/* Validation Summary + Excel Export Bar */}
              <div
                className="bg-base-100 p-4 flex flex-wrap items-center justify-between gap-3"
                style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)' }}
              >
                <div className="flex items-center gap-3 flex-wrap">
                  <span
                    className="badge gap-1 font-bold"
                    style={{
                      background: activeValidation?.ok ? 'rgba(16,185,129,0.14)' : 'rgba(220,38,38,0.14)',
                      color: activeValidation?.ok ? '#059669' : '#dc2626',
                      border: 'none',
                    }}
                  >
                    {activeValidation?.ok ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
                    {activeValidation?.ok ? 'Final Validation PASSED (0 issues)' : `${activeValidation?.issues.length ?? 0} Issues`}
                  </span>
                  <span className="text-xs font-semibold" style={{ color: 'var(--text-light)' }}>
                    Room Conflicts:{' '}
                    {activeValidation?.issues.filter((i) => i.code.includes('ROOM')).length ?? 0} · Lecturer Conflicts:{' '}
                    {activeValidation?.issues.filter((i) => i.code.includes('LECTURER')).length ?? 0} · Section Conflicts:{' '}
                    {activeValidation?.issues.filter((i) => i.code.includes('SECTION')).length ?? 0}
                  </span>
                  <span className="text-xs font-semibold" style={{ color: 'var(--text-light)' }}>
                    Sem {activeGeneration.semesterNo} · ID: {activeGeneration.generationId.slice(0, 14)} · Seed: {activeGeneration.randomSeed} · Novelty:{' '}
                    {(activeGeneration.noveltyScore * 100).toFixed(1)}% · Sessions: {activeSchedules.length}
                    {activeGeneration.distributionSummary && (
                      <>
                        {' · '}Overall 2p: {(activeGeneration.distributionSummary.twoPeriodRatio * 100).toFixed(0)}% (
                        {activeGeneration.distributionSummary.twoPeriodSessions}/{activeGeneration.distributionSummary.totalSessions})
                        {typeof activeGeneration.distributionSummary.flexibleLectureTwoPeriodRatio === 'number' && (
                          <>
                            {' · '}Flexible LECTURE 2p:{' '}
                            <strong>{(activeGeneration.distributionSummary.flexibleLectureTwoPeriodRatio * 100).toFixed(0)}%</strong> (
                            {activeGeneration.distributionSummary.flexibleLectureTwoPeriodSessions}/
                            {activeGeneration.distributionSummary.flexibleLectureSessions},{' '}
                            {activeGeneration.distributionSummary.softTargetStatus})
                          </>
                        )}
                        {typeof activeGeneration.distributionSummary.mandatoryLabSessions === 'number' &&
                          activeGeneration.distributionSummary.mandatoryLabSessions > 0 && (
                            <>
                              {' · '}Mandatory LAB 2p:{' '}
                              {(activeGeneration.distributionSummary.mandatoryLabTwoPeriodRatio * 100).toFixed(0)}% (
                              {activeGeneration.distributionSummary.mandatoryLabTwoPeriodSessions}/
                              {activeGeneration.distributionSummary.mandatoryLabSessions})
                            </>
                          )}
                      </>
                    )}
                  </span>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <select
                    aria-label="Preview Section Filter"
                    value={previewSectionFilter}
                    onChange={(e) => setPreviewSectionFilter(e.target.value)}
                    className="select select-xs select-bordered"
                  >
                    <option value="ALL">All Sections</option>
                    {(refData?.sections ?? []).map((s) => (
                      <option key={s.sectionId} value={s.sectionId}>
                        Section {s.sectionName}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Preview Day Filter"
                    value={previewDayFilter}
                    onChange={(e) => setPreviewDayFilter(e.target.value)}
                    className="select select-xs select-bordered"
                  >
                    <option value="ALL">All Days</option>
                    {[1, 2, 3, 4, 5].map((d) => (
                      <option key={d} value={String(d)}>
                        {DAY_LABELS[d]}
                      </option>
                    ))}
                  </select>
                  {!previewIsSimulation && (
                    <button
                      type="button"
                      onClick={() => void handleExportExcelV2()}
                      className="btn btn-xs gap-1.5 border-none text-white cursor-pointer"
                      style={{ background: '#059669', fontWeight: 700 }}
                    >
                      <Download size={13} /> Export V2 Excel (.xlsx)
                    </button>
                  )}
                </div>
              </div>

              {/* Weekly Grid Preview (V1-style per-section CSS Grid + Unified ElectiveCard + CourseInfoPanel) */}
              <div
                className="bg-base-100 p-4 overflow-x-auto space-y-6"
                style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)' }}
              >
                {(() => {
                  const visibleDays = [1, 2, 3, 4, 5].filter(
                    (day) => previewDayFilter === 'ALL' || String(day) === previewDayFilter,
                  );
                  const colIndexOf = (period: number) => (period <= 3 ? period + 1 : period + 2);

                  // Group by section (just like V1 WeeklyTimetableGrid) so each section has a clean, non-stacked grid
                  const sectionBuckets = new Map<string, { sectionId: string; sectionName: string; items: V2ScheduledSession[] }>();
                  for (const s of filteredPreviewSchedules) {
                    for (let i = 0; i < s.sectionIds.length; i++) {
                      const secId = s.sectionIds[i];
                      const secName = s.sectionNames[i] ?? secId;
                      if (previewSectionFilter !== 'ALL' && secId !== previewSectionFilter) continue;
                      const bucket = sectionBuckets.get(secId) ?? { sectionId: secId, sectionName: secName, items: [] };
                      bucket.items.push(s);
                      sectionBuckets.set(secId, bucket);
                    }
                  }
                  const orderedBuckets = [...sectionBuckets.values()].sort((a, b) =>
                    a.sectionName.localeCompare(b.sectionName),
                  );

                  const renderCourseInfoPanel = (items: V2ScheduledSession[]) => {
                    const byCode = new Map<
                      string,
                      { code: string; name: string; metaKey: string; staff: Set<string> }
                    >();
                    for (const s of items) {
                      if (s.activityKind === 'LMS' || s.activityKind === 'ASSIGNMENT') continue;
                      const existing = byCode.get(s.courseCode);
                      const staffStr = s.staffNames.join(', ');
                      if (existing) {
                        if (staffStr) existing.staff.add(staffStr);
                      } else {
                        byCode.set(s.courseCode, {
                          code: s.courseCode,
                          name: s.courseName || s.courseCode,
                          metaKey: s.meetingType,
                          staff: new Set(staffStr ? [staffStr] : []),
                        });
                      }
                    }
                    const rows = [...byCode.values()].sort((a, b) => a.code.localeCompare(b.code));
                    if (rows.length === 0) return null;
                    return (
                      <div
                        style={{
                          marginTop: 14,
                          border: '1px solid var(--surface-border)',
                          borderRadius: 'var(--radius-md)',
                          background: 'var(--surface-soft)',
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 8,
                            padding: '10px 14px',
                            borderBottom: '1px solid var(--surface-border)',
                          }}
                        >
                          <BookOpen size={13} style={{ color: 'var(--primary)' }} />
                          <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--accent)' }}>
                            Course Information
                          </span>
                          <span style={{ fontSize: 10.5, color: 'var(--text-lighter)', fontWeight: 600 }}>
                            ({rows.length} {rows.length === 1 ? 'course' : 'courses'})
                          </span>
                        </div>
                        <div
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            padding: '8px 14px',
                            gap: 6,
                            maxHeight: 240,
                            overflowY: 'auto',
                          }}
                        >
                          {rows.map((r) => {
                            const meta = V2_CARD_META[r.metaKey] ?? V2_CARD_META.LECTURE;
                            return (
                              <div key={r.code} style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                                <span
                                  className="badge badge-xs"
                                  style={{
                                    background: meta.bg,
                                    color: meta.fg,
                                    border: 'none',
                                    fontWeight: 700,
                                    flexShrink: 0,
                                  }}
                                >
                                  {meta.label}
                                </span>
                                <span
                                  style={{
                                    fontSize: 11.5,
                                    fontWeight: 800,
                                    color: 'var(--accent)',
                                    fontFamily: 'Consolas, Menlo, monospace',
                                    flexShrink: 0,
                                  }}
                                >
                                  {r.code}
                                </span>
                                <span
                                  title={r.name}
                                  style={{
                                    fontSize: 11.5,
                                    color: 'var(--text)',
                                    fontWeight: 600,
                                    flex: 1,
                                    minWidth: 0,
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  {r.name}
                                </span>
                                <span
                                  title={[...r.staff].join(', ')}
                                  style={{
                                    fontSize: 11,
                                    color: 'var(--text-light)',
                                    flexShrink: 0,
                                    maxWidth: 300,
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  {[...r.staff].join(', ') || '—'}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  };

                  const renderSectionGrid = (items: V2ScheduledSession[]) => (
                    <div
                      style={{
                        display: 'grid',
                        gap: 1,
                        minWidth: 940,
                        gridTemplateColumns: V2_GRID_COLUMNS,
                      }}
                    >
                      {/* Top-left DAY Header */}
                      <div
                        style={{
                          padding: '9px 10px',
                          fontSize: 10,
                          fontWeight: 700,
                          color: 'var(--text-light)',
                          letterSpacing: '0.5px',
                          textTransform: 'uppercase',
                          display: 'flex',
                          alignItems: 'center',
                        }}
                      >
                        Day
                      </div>

                      {/* Period & LUNCH Column Headers */}
                      {V2_GRID_HEADERS.map((h, ci) => {
                        const isLunch = h === 'LUNCH';
                        const headerPeriod = ci < 3 ? ci + 1 : ci;
                        return (
                          <div
                            key={h}
                            style={{
                              padding: '9px 10px',
                              fontSize: 11,
                              fontWeight: 800,
                              color: isLunch ? '#d97706' : 'var(--primary)',
                              textAlign: 'center',
                              background: isLunch ? 'rgba(251,191,36,0.12)' : 'var(--secondary-lighter)',
                              borderRadius: 6,
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 2,
                              justifyContent: 'center',
                            }}
                          >
                            <span>{h}</span>
                            <span style={{ fontSize: 9.5, fontWeight: 500, color: 'var(--text-lighter)' }}>
                              {isLunch ? '12:00–1:00' : (PERIOD_TIME_LABELS[headerPeriod] ?? '')}
                            </span>
                          </div>
                        );
                      })}

                      {/* Day Rows */}
                      {visibleDays.map((day, di) => {
                        // Build half-day segment map so consecutive 2p sessions span 2 columns cleanly
                        // and co-located elective alternatives group into ONE unified ElectiveCard frame!
                        const dayStarts = new Map<number, Array<{ s: V2ScheduledSession; segEnd: number }>>();
                        const dayCovered = new Set<number>();
                        for (const ss of items) {
                          if (ss.dayOfWeek !== day) continue;
                          for (const [segStart, segEnd] of v2SegmentsOf(ss)) {
                            const arr = dayStarts.get(segStart) ?? [];
                            arr.push({ s: ss, segEnd });
                            dayStarts.set(segStart, arr);
                            for (let p = segStart + 1; p <= segEnd; p++) dayCovered.add(p);
                          }
                        }

                        return (
                          <Fragment key={day}>
                            {/* Sticky Day Cell */}
                            <div
                              className="bg-base-100"
                              style={{
                                gridColumn: 1,
                                gridRow: di + 2,
                                position: 'sticky',
                                left: 0,
                                zIndex: 5,
                                minHeight: V2_GRID_CELL_MIN_HEIGHT,
                                padding: '10px 12px',
                                fontSize: 12.5,
                                fontWeight: 800,
                                color: 'var(--accent)',
                                borderRadius: 6,
                                borderStyle: 'solid',
                                borderWidth: '1.5px',
                                borderColor: 'var(--surface-border)',
                                display: 'flex',
                                flexDirection: 'column',
                                justifyContent: 'center',
                                gap: 3,
                                boxShadow: '1px 0 0 var(--surface-border)',
                              }}
                            >
                              <span>{DAY_LABELS[day]}</span>
                            </div>

                            {V2_GRID_HEADERS.map((h, ci) => {
                              if (h === 'LUNCH') return null;
                              const period = ci < 3 ? ci + 1 : ci;
                              if (dayCovered.has(period)) return null;

                              const groupStarts = dayStarts.get(period) ?? [];
                              if (groupStarts.length === 0) {
                                return (
                                  <div
                                    key={`${day}-${period}`}
                                    style={{
                                      gridColumn: `${colIndexOf(period)} / ${colIndexOf(period) + 1}`,
                                      gridRow: di + 2,
                                      minHeight: V2_GRID_CELL_MIN_HEIGHT,
                                      minWidth: 0,
                                      borderRadius: 6,
                                      borderStyle: 'solid',
                                      borderWidth: '1.5px',
                                      borderColor: 'var(--surface-border)',
                                      background: 'var(--secondary-lighter)',
                                      padding: 5,
                                    }}
                                  />
                                );
                              }

                              const segEnd = Math.max(...groupStarts.map((x) => x.segEnd));
                              const isElectiveCluster =
                                groupStarts.length > 1 &&
                                (groupStarts.every((x) => Boolean(x.s.electiveBlockId)) ||
                                  new Set(groupStarts.map((x) => x.s.courseCode)).size === groupStarts.length);

                              return (
                                <div
                                  key={`${day}-${period}`}
                                  style={{
                                    gridColumn: `${colIndexOf(period)} / ${colIndexOf(segEnd) + 1}`,
                                    gridRow: di + 2,
                                    minHeight: V2_GRID_CELL_MIN_HEIGHT,
                                    minWidth: 0,
                                    borderRadius: 6,
                                    borderStyle: 'solid',
                                    borderWidth: '1.5px',
                                    borderColor: 'var(--surface-border)',
                                    background: 'var(--secondary-lighter)',
                                    padding: 5,
                                    position: 'relative',
                                    zIndex: 1,
                                  }}
                                >
                                  {isElectiveCluster ? (
                                    (() => {
                                      const elecItems = groupStarts.map((x) => x.s);
                                      const meta = v2MetaForSession(elecItems[0]);
                                      const isP3P4Lab =
                                        elecItems[0].meetingType === 'LAB' &&
                                        elecItems[0].startPeriodNo === 3 &&
                                        elecItems[0].endPeriodNo === 4;
                                      const roomsText = elecItems
                                        .map((x) => x.roomNumber)
                                        .filter(Boolean)
                                        .join(' / ');
                                      return (
                                        <button
                                          type="button"
                                          onClick={() => setSelectedElectiveGroup(elecItems)}
                                          title={elecItems
                                            .map(
                                              (x) =>
                                                `${x.courseCode} · ${x.courseName} · ${x.staffNames.join(', ')} · ${x.roomNumber}`,
                                            )
                                            .join('\n')}
                                          className="cursor-pointer transition-opacity hover:opacity-90"
                                          style={{
                                            background: meta.cardBg,
                                            border: meta.cardBorder,
                                            borderRadius: 'var(--radius-md)',
                                            padding: '6px 10px',
                                            height: '100%',
                                            width: '100%',
                                            boxSizing: 'border-box',
                                            display: 'flex',
                                            flexDirection: 'column',
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                            gap: 4,
                                            overflow: 'hidden',
                                          }}
                                        >
                                          <span
                                            style={{
                                              fontSize: 11,
                                              fontWeight: 800,
                                              color: 'var(--accent)',
                                              letterSpacing: '0.1px',
                                              lineHeight: 1.4,
                                              textAlign: 'center',
                                              maxWidth: '100%',
                                              overflowWrap: 'anywhere',
                                            }}
                                          >
                                            {elecItems.map((x) => x.courseCode).join(' / ')}
                                          </span>
                                          <span
                                            style={{
                                              fontSize: 8.5,
                                              fontWeight: 700,
                                              color: 'var(--text-lighter)',
                                              letterSpacing: '0.3px',
                                              textTransform: 'uppercase',
                                            }}
                                          >
                                            {elecItems.length} electives{isP3P4Lab ? ' · P3–P4 Lab' : ''}
                                          </span>
                                          {roomsText && (
                                            <span
                                              style={{
                                                display: 'inline-flex',
                                                alignItems: 'center',
                                                gap: 3,
                                                fontSize: 9.5,
                                                fontWeight: 700,
                                                color: 'var(--text-light)',
                                                maxWidth: '100%',
                                                overflow: 'hidden',
                                                textOverflow: 'ellipsis',
                                                whiteSpace: 'nowrap',
                                              }}
                                            >
                                              <DoorOpen size={10} style={{ flexShrink: 0 }} />
                                              {roomsText}
                                            </span>
                                          )}
                                        </button>
                                      );
                                    })()
                                  ) : (
                                    <div style={{ display: 'flex', flexDirection: 'row', gap: 4, height: '100%' }}>
                                      {groupStarts.map(({ s: h }) => {
                                        const isResidual =
                                          h.activityKind === 'LMS' || h.activityKind === 'ASSIGNMENT';
                                        const isP3P4Lab =
                                          h.meetingType === 'LAB' && h.startPeriodNo === 3 && h.endPeriodNo === 4;
                                        const isHypothetical = Boolean(
                                          h.roomNumber && /^SIM-LAB-/i.test(h.roomNumber),
                                        );
                                        const meta = v2MetaForSession(h);
                                        return (
                                          <button
                                            key={h._id}
                                            type="button"
                                            onClick={() => setSelectedSession(h)}
                                            title={
                                              isResidual
                                                ? meta.label
                                                : `${h.courseCode} · ${h.courseName}${h.staffNames.length > 0 ? ' · ' + h.staffNames.join(', ') : ''}${h.roomNumber ? ' · ' + h.roomNumber : ''}`
                                            }
                                            className="cursor-pointer transition-opacity hover:opacity-90"
                                            style={{
                                              flex: '1 1 0%',
                                              minWidth: 0,
                                              background: meta.cardBg,
                                              border: isP3P4Lab
                                                ? '1.5px solid #7c3aed'
                                                : meta.cardBorder,
                                              borderRadius: 'var(--radius-md)',
                                              padding: '6px 10px',
                                              width: '100%',
                                              height: '100%',
                                              display: 'flex',
                                              flexDirection: 'column',
                                              alignItems: 'center',
                                              justifyContent: 'center',
                                              gap: 4,
                                              overflow: 'hidden',
                                              boxSizing: 'border-box',
                                            }}
                                          >
                                            <span
                                              style={{
                                                fontSize: isResidual ? 11 : 13.5,
                                                fontWeight: 800,
                                                color: 'var(--accent)',
                                                letterSpacing: '0.2px',
                                                maxWidth: '100%',
                                                overflow: 'hidden',
                                                textOverflow: 'ellipsis',
                                                whiteSpace: 'nowrap',
                                                textAlign: 'center',
                                              }}
                                            >
                                              {isResidual ? meta.label.toUpperCase() : h.courseCode}
                                            </span>
                                            {!isResidual && (
                                              <span
                                                className="badge badge-xs"
                                                style={{
                                                  background: meta.bg,
                                                  color: meta.fg,
                                                  border: 'none',
                                                  fontWeight: 700,
                                                  lineHeight: 1,
                                                  padding: '1px 5px',
                                                  fontSize: 9.5,
                                                  letterSpacing: '0.3px',
                                                  textTransform: 'uppercase',
                                                }}
                                              >
                                                {meta.label}
                                                {isP3P4Lab ? ' · P3–P4' : ''}
                                              </span>
                                            )}
                                            {!isResidual && (
                                              <span
                                                style={{
                                                  display: 'inline-flex',
                                                  alignItems: 'center',
                                                  gap: 3,
                                                  fontSize: 9.5,
                                                  fontWeight: 700,
                                                  color: isHypothetical ? '#b45309' : 'var(--text-light)',
                                                  lineHeight: 1,
                                                  maxWidth: '100%',
                                                  overflow: 'hidden',
                                                  textOverflow: 'ellipsis',
                                                  whiteSpace: 'nowrap',
                                                }}
                                              >
                                                <DoorOpen size={10} style={{ flexShrink: 0 }} />
                                                {h.roomNumber || '—'}
                                                {isHypothetical ? ' (SIM)' : ''}
                                              </span>
                                            )}
                                          </button>
                                        );
                                      })}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </Fragment>
                        );
                      })}

                      {/* Vertical Lunch Strip spanning all visible day rows */}
                      <div
                        style={{
                          gridColumn: 5,
                          gridRow: `2 / ${visibleDays.length + 2}`,
                          alignSelf: 'stretch',
                          width: '100%',
                          minHeight: V2_GRID_CELL_MIN_HEIGHT * visibleDays.length,
                          zIndex: 1,
                          background:
                            'repeating-linear-gradient(45deg, var(--divider), var(--divider) 6px, var(--secondary-lighter) 6px, var(--secondary-lighter) 12px)',
                          borderLeft: '1.5px dashed var(--surface-border)',
                          borderRight: '1.5px dashed var(--surface-border)',
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          justifyContent: 'space-evenly',
                        }}
                      >
                        {[...'LUNCH'].reverse().map((ch, li) => (
                          <span
                            key={`${ch}-${li}`}
                            style={{
                              fontSize: 10,
                              fontWeight: 700,
                              color: 'var(--text-lighter)',
                              fontStyle: 'italic',
                              lineHeight: 1,
                            }}
                          >
                            {ch}
                          </span>
                        ))}
                      </div>
                    </div>
                  );

                  if (orderedBuckets.length <= 1) {
                    const singleItems = orderedBuckets[0]?.items ?? filteredPreviewSchedules;
                    return (
                      <div>
                        {orderedBuckets[0] && (
                          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 8, flexWrap: 'wrap' }}>
                            <span style={{ fontSize: 14, fontWeight: 800, color: 'var(--accent)' }}>
                              Semester {activeGeneration.semesterNo} — Section {orderedBuckets[0].sectionName}
                            </span>
                          </div>
                        )}
                        {renderSectionGrid(singleItems)}
                        {renderCourseInfoPanel(singleItems)}
                      </div>
                    );
                  }

                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
                      {orderedBuckets.map((bucket) => (
                        <div key={bucket.sectionId}>
                          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 8, flexWrap: 'wrap' }}>
                            <span style={{ fontSize: 14, fontWeight: 800, color: 'var(--accent)' }}>
                              Semester {activeGeneration.semesterNo} — Section {bucket.sectionName}
                            </span>
                            <span style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-lighter)' }}>
                              ({bucket.items.length} sessions)
                            </span>
                          </div>
                          {renderSectionGrid(bucket.items)}
                          {renderCourseInfoPanel(bucket.items)}
                        </div>
                      ))}
                    </div>
                  );
                })()}
              </div>

              {/* Elective Group Detail Modal Dialog */}
              {selectedElectiveGroup && selectedElectiveGroup.length > 0 && (
                <div
                  role="dialog"
                  aria-modal="true"
                  aria-label="Elective Block Details"
                  className="fixed inset-0 z-50 flex items-center justify-center p-4"
                  style={{ background: 'rgba(15,23,42,0.5)' }}
                  onClick={() => setSelectedElectiveGroup(null)}
                >
                  <div
                    className="bg-base-100 p-5 w-full max-w-lg space-y-3"
                    style={{
                      borderRadius: 'var(--radius-lg)',
                      border: '1px solid var(--surface-border)',
                      boxShadow: '0 20px 45px rgba(0,0,0,0.25)',
                    }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="text-base font-bold" style={{ color: 'var(--accent)' }}>
                          {selectedElectiveGroup[0].electiveBlockName || 'Elective Block'}
                        </div>
                        <div className="text-xs" style={{ color: 'var(--text-light)' }}>
                          Semester {selectedElectiveGroup[0].semesterNo} · Section{' '}
                          {selectedElectiveGroup[0].sectionNames.join(', ')} ·{' '}
                          {DAY_LABELS[selectedElectiveGroup[0].dayOfWeek]} P{selectedElectiveGroup[0].startPeriodNo}–P
                          {selectedElectiveGroup[0].endPeriodNo} (
                          {selectedElectiveGroup[0].endPeriodNo - selectedElectiveGroup[0].startPeriodNo + 1} teaching
                          periods)
                        </div>
                      </div>
                      <button
                        type="button"
                        aria-label="Close elective details"
                        onClick={() => setSelectedElectiveGroup(null)}
                        className="btn btn-xs btn-ghost"
                      >
                        ✕
                      </button>
                    </div>
                    {selectedElectiveGroup[0].meetingType === 'LAB' &&
                      selectedElectiveGroup[0].startPeriodNo === 3 &&
                      selectedElectiveGroup[0].endPeriodNo === 4 && (
                        <div
                          className="p-2 rounded text-[11px]"
                          style={{ background: 'rgba(124,58,237,0.1)', color: '#5b21b6' }}
                        >
                          <strong>Lunch-Spanning 2-Period LAB:</strong> P3 (11:00–12:00) + Lunch (12:00–1:00,
                          Non-Teaching) + P4 (1:00–2:00)
                        </div>
                      )}
                    <div className="space-y-2 text-xs">
                      {selectedElectiveGroup.map((alt) => (
                        <div
                          key={alt._id}
                          className="p-2.5 rounded flex flex-col gap-0.5"
                          style={{ background: 'var(--divider)', border: '1px solid var(--surface-border)' }}
                        >
                          <div className="font-bold" style={{ color: 'var(--accent)' }}>
                            {alt.courseCode} — {alt.courseName} ({alt.meetingType})
                          </div>
                          <div style={{ color: 'var(--text-light)' }}>
                            Lecturer: {alt.staffNames.join(', ') || '—'} · Room: {alt.roomNumber || '—'} ({alt.roomType},{' '}
                            {alt.building})
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="flex justify-end pt-1">
                      <button
                        type="button"
                        onClick={() => setSelectedElectiveGroup(null)}
                        className="btn btn-xs btn-primary"
                      >
                        Close
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* Session Detail Modal Dialog */}
              {selectedSession && (
                <div
                  role="dialog"
                  aria-modal="true"
                  aria-label="Session Details"
                  className="fixed inset-0 z-50 flex items-center justify-center p-4"
                  style={{ background: 'rgba(15,23,42,0.5)' }}
                  onClick={() => setSelectedSession(null)}
                >
                  <div
                    className="bg-base-100 p-5 w-full max-w-md space-y-3"
                    style={{
                      borderRadius: 'var(--radius-lg)',
                      border: '1px solid var(--surface-border)',
                      boxShadow: '0 20px 45px rgba(0,0,0,0.25)',
                    }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="text-base font-bold" style={{ color: 'var(--accent)' }}>
                          {selectedSession.courseCode} — {selectedSession.courseName}
                        </div>
                        <div className="text-xs" style={{ color: 'var(--text-light)' }}>
                          Semester {selectedSession.semesterNo} ·{' '}
                          {selectedSession.activityKind === 'LMS' || selectedSession.activityKind === 'ASSIGNMENT'
                            ? `${selectedSession.activityKind} (Residual Free Cell)`
                            : selectedSession.meetingType}
                        </div>
                      </div>
                      <button
                        type="button"
                        aria-label="Close session details"
                        onClick={() => setSelectedSession(null)}
                        className="btn btn-xs btn-ghost"
                      >
                        ✕
                      </button>
                    </div>

                    <div className="text-xs space-y-1.5" style={{ color: 'var(--text)' }}>
                      <div>
                        <strong>Day:</strong> {DAY_LABELS[selectedSession.dayOfWeek] ?? `Day ${selectedSession.dayOfWeek}`}
                      </div>
                      <div>
                        <strong>Periods:</strong> P{selectedSession.startPeriodNo}–P{selectedSession.endPeriodNo} (
                        {selectedSession.endPeriodNo - selectedSession.startPeriodNo + 1} teaching period
                        {selectedSession.endPeriodNo - selectedSession.startPeriodNo + 1 > 1 ? 's' : ''})
                      </div>
                      {selectedSession.meetingType === 'LAB' &&
                        selectedSession.startPeriodNo === 3 &&
                        selectedSession.endPeriodNo === 4 && (
                          <div
                            className="p-2 rounded text-[11px]"
                            style={{ background: 'rgba(124,58,237,0.1)', color: '#5b21b6' }}
                          >
                            <strong>Lunch-Spanning 2-Period LAB:</strong>
                            <div>• P3: 11:00–12:00 (Teaching Period 1)</div>
                            <div>• Lunch: 12:00–1:00 (Non-Teaching Break — not counted)</div>
                            <div>• P4: 1:00–2:00 (Teaching Period 2)</div>
                          </div>
                        )}
                      <div>
                        <strong>Section(s):</strong> {selectedSession.sectionNames.join(', ')}
                        {selectedSession.combinedClassId ? ' (Combined Lecture)' : ''}
                      </div>
                      {selectedSession.electiveBlockName && (
                        <div>
                          <strong>Elective Block:</strong> {selectedSession.electiveBlockName}
                        </div>
                      )}
                      <div>
                        <strong>Lecturer(s):</strong>{' '}
                        {selectedSession.staffNames.length > 0 ? selectedSession.staffNames.join(', ') : 'None (Residual)'}
                      </div>
                      <div>
                        <strong>Room:</strong> {selectedSession.roomNumber || 'None'} ({selectedSession.roomType},{' '}
                        {selectedSession.building})
                        {selectedSession.roomNumber && /^SIM-LAB-/i.test(selectedSession.roomNumber) && (
                          <span className="ml-1 badge badge-xs badge-warning font-bold">HYPOTHETICAL · SIMULATION_ONLY</span>
                        )}
                      </div>
                    </div>

                    <div className="flex justify-end pt-1">
                      <button
                        type="button"
                        onClick={() => setSelectedSession(null)}
                        className="btn btn-xs btn-primary"
                      >
                        Close
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* TAB 3: V2 GENERATION SESSIONS (V1-STYLE: ONE SESSION = ALL TIMETABLES GENERATED IN THAT SESSION) */}
      {activeTab === 'history' && (
        <section
          className="bg-base-100 p-5 space-y-4"
          style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)' }}
        >
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div>
              <div className="flex items-center gap-2 font-bold text-sm" style={{ color: 'var(--accent)' }}>
                <ShieldCheck size={16} style={{ color: 'var(--primary)' }} />
                V2 Generation Sessions ({generationSessions.length})
              </div>
              <p className="text-xs m-0 mt-0.5" style={{ color: 'var(--text-light)' }}>
                Click any session to inspect all semester timetables generated together in that session.
              </p>
            </div>
          </div>

          {generationSessions.length === 0 ? (
            <div className="text-xs py-10 text-center" style={{ color: 'var(--text-lighter)' }}>
              No V2 generation sessions yet. Use <strong>Generate Official Global</strong> above to create a session.
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
              {generationSessions.map((session) => {
                const totalSchedules = session.items.reduce((sum, g) => sum + g.scheduleCount, 0);
                const isLoading = loadingTermId === session.batchKey;
                return (
                  <div
                    key={session.batchKey}
                    onClick={() => void handleOpenTermHistory(session.batchKey, session.academicYearLabel, session.items)}
                    className="p-4 rounded-xl cursor-pointer transition-all hover:shadow-md flex flex-col justify-between gap-3"
                    style={{
                      background: 'var(--surface-soft)',
                      border: '1.5px solid var(--surface-border)',
                    }}
                  >
                    <div className="space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-extrabold text-sm truncate" style={{ color: 'var(--accent)' }}>
                            {session.academicYearLabel}
                          </div>
                          <div className="text-[11px]" style={{ color: 'var(--text-light)' }}>
                            {new Date(session.createdAt).toLocaleString()}
                          </div>
                        </div>
                        <span
                          className="badge badge-xs font-bold shrink-0"
                          style={{ background: 'rgba(16,185,129,0.14)', color: '#059669', border: 'none' }}
                        >
                          COMPLETED
                        </span>
                      </div>

                      <div className="flex flex-wrap gap-1.5">
                        {session.items.map((g) => (
                          <span
                            key={g.generationId}
                            className="badge badge-xs font-semibold"
                            style={{ background: 'rgba(40,114,161,0.12)', color: 'var(--primary)', border: 'none' }}
                          >
                            Sem {g.semesterNo} · {g.scheduleCount} sessions
                          </span>
                        ))}
                      </div>
                    </div>

                    <div
                      className="flex items-center justify-between text-[11px] pt-2 border-t"
                      style={{ borderColor: 'var(--surface-border)', color: 'var(--text-light)' }}
                    >
                      <span>
                        {session.items.length} semester{session.items.length !== 1 ? 's' : ''} · {totalSchedules} total
                      </span>
                      <div className="flex items-center gap-2">
                        <span className="font-bold inline-flex items-center gap-1" style={{ color: 'var(--primary)' }}>
                          {isLoading ? <Loader2 size={12} className="animate-spin" /> : <Eye size={12} />}
                          Open Session
                        </span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeleteGenerationBatch(session.items.map((g) => g.generationId));
                          }}
                          className="btn btn-ghost btn-xs btn-circle text-error"
                          title="Delete this generation session"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* TAB 4: ROOM CONFIGURATION OVERVIEW (READ-ONLY) */}
      {activeTab === 'rooms' && (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {[
            { title: 'Theatres (Combined LECTURE)', list: roomStats.theatres },
            { title: 'Computer Labs (LAB)', list: roomStats.labs },
            { title: 'Practical Lab (PRACTICAL)', list: roomStats.practicalLabs },
            { title: 'Language Lab (LISTENING)', list: roomStats.languageLabs },
            { title: 'Classrooms (Single LECTURE)', list: roomStats.classrooms },
          ].map((group) => (
            <section
              key={group.title}
              className="bg-base-100 p-4"
              style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)' }}
            >
              <div className="font-bold text-sm mb-2" style={{ color: 'var(--accent)' }}>
                {group.title} ({group.list.length})
              </div>
              <div className="flex flex-wrap gap-1.5">
                {group.list.map((r) => (
                  <span
                    key={r._id}
                    className="badge badge-sm"
                    style={{ background: 'var(--divider)', color: 'var(--text)', border: '1px solid var(--surface-border)' }}
                  >
                    {r.roomNumber} ({r.capacity})
                  </span>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
