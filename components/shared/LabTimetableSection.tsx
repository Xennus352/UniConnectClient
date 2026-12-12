'use client';

// ============================================================================
// components/shared/LabTimetableSection.tsx
//
// Dedicated Lab Timetable view. Shows LAB rows only (persisted meetingType),
// never LABs inferred from room names, never LECTURE/LMS/ASSIGNMENT rows.
//
// Data source: the PUBLISHED generation of the selected term only
// (getPublishedSchedules). Draft / completed generations are never exposed
// here, so admins, lecturers and students all see the same published labs.
//
// The view groups labs by semester + section, exactly like the published
// timetable, and renders one spanning card per lab (split at lunch so no card
// can ever occupy the LUNCH column).
// ============================================================================

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  apiFetch,
  getGenerations,
  getPublishedSchedules,
  getTimetableTimeGrid,
  PERSISTED_LUNCH_LABEL,
  type AcademicTermRecord,
  type GenerationSessionResponse,
  type ScheduleResponse,
  type StudentRecord,
} from '@/components/shared/api';
import {
  isLabRow,
  sectionsOfRow,
} from '@/components/shared/timetableRooms';
import {
  groupLabRows,
  LabScheduleGrids,
  LAB_DAY_LABELS,
  type LabGroupMode,
} from '@/components/shared/LabGrid';
import { useUniversityData } from '@/components/shared/useUniversityData';
import { academicYearLabel, filterDisplayTerms } from '@/components/shared/terms';
import {
  CalendarDays, ChevronDown, FlaskConical, LayoutGrid, Search,
} from 'lucide-react';

const termYearLabel = (t: AcademicTermRecord): string => `AY ${academicYearLabel(t.academicYear)}`;

const termOptionLabel = (t: AcademicTermRecord): string => {
  const kind = t.examTypeId ? (t.examTypeId.includes('final') ? 'Final Exam' : 'Midterm Exam') : 'Base Term';
  return `${termYearLabel(t)} — ${kind}`;
};

const termKindLabel = (t: AcademicTermRecord | null): string => {
  if (!t) return '';
  return t.examTypeId ? (t.examTypeId.includes('final') ? 'Final Exam' : 'Midterm Exam') : 'Base Term';
};

const selectStyle: React.CSSProperties = {
  padding: '8px 30px 8px 10px',
  borderRadius: 'var(--radius-md)',
  border: '1.5px solid var(--surface-border)',
  background: 'var(--surface-soft, var(--divider))',
  color: 'var(--text)',
  fontSize: 12.5,
  fontWeight: 600,
  outline: 'none',
  cursor: 'pointer',
  appearance: 'none',
  maxWidth: '100%',
};

export function LabTimetableSection({ studentMode = false }: { studentMode?: boolean } = {}) {
  const { data: terms } = useUniversityData<AcademicTermRecord[]>(
    useCallback(() => (studentMode ? Promise.resolve([]) : apiFetch<AcademicTermRecord[]>('/api/terms')), [studentMode]),
  );

  // Exam terms are separate timetables; hide redundant Base Term whenever
  // explicit Midterm/Final exam terms exist for that academic year.
  const termOptions = useMemo(() => filterDisplayTerms(terms), [terms]);

  const [selectedTermId, setSelectedTermId] = useState('');
  const [publishedByTerm, setPublishedByTerm] = useState<Record<string, string>>({});
  const [termsChecked, setTermsChecked] = useState(studentMode);
  const [studentInfo, setStudentInfo] = useState<StudentRecord | null>(null);

  useEffect(() => {
    if (studentMode || selectedTermId || termOptions.length === 0) return undefined;
    let alive = true;
    (async () => {
      try {
        const lists = await Promise.all(
          termOptions.map((t) => getGenerations(t.termId).catch(() => [] as GenerationSessionResponse[])),
        );
        const published: Record<string, string> = {};
        const withPublished: Array<{ term: AcademicTermRecord; publishedAt: string }> = [];
        termOptions.forEach((t, i) => {
          const generation = (lists[i] ?? []).find((g) => g.status === 'PUBLISHED' && g.publishedAt);
          if (generation?.publishedAt) {
            published[t.termId] = generation.publishedAt;
            withPublished.push({ term: t, publishedAt: generation.publishedAt });
          }
        });
        if (!alive) return;
        setPublishedByTerm(published);
        setTermsChecked(true);
        if (withPublished.length > 0) {
          withPublished.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
          setSelectedTermId(withPublished[0].term.termId);
        } else {
          setSelectedTermId(termOptions[0].termId);
        }
      } catch {
        if (alive) {
          setTermsChecked(true);
          setSelectedTermId(termOptions[0].termId);
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [studentMode, selectedTermId, termOptions]);

  const activeTerm = termOptions.find((t) => t.termId === selectedTermId) ?? null;
  const termId = activeTerm?.termId ?? '';

  const [periodLabels, setPeriodLabels] = useState<string[]>([]);
  const [lunchLabel, setLunchLabel] = useState<string>('');
  useEffect(() => {
    let on = true;
    getTimetableTimeGrid().then((g) => {
      if (on) {
        setPeriodLabels(g.periodLabels);
        setLunchLabel(g.lunchLabel);
      }
    });
    return () => {
      on = false;
    };
  }, []);

  // Published rows only. There is deliberately no draft/generation selector.
  const [allRows, setAllRows] = useState<ScheduleResponse[] | null>(null);
  const [loadingRows, setLoadingRows] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (studentMode) {
      let on = true;
      const loadStudentLabs = async () => {
        setLoadError(null);
        setLoadingRows(true);
        setAllRows(null);
        try {
          const self = await apiFetch<StudentRecord>('/api/students/me');
          if (!on) return;
          setStudentInfo(self);
          const rows = await apiFetch<ScheduleResponse[]>(
            `/api/students/${self.studentId}/schedules?meetingType=LAB`,
          );
          if (on) setAllRows(rows);
        } catch (error) {
          if (on) setLoadError(error instanceof Error ? error.message : String(error));
        } finally {
          if (on) setLoadingRows(false);
        }
      };
      void loadStudentLabs();
      return () => {
        on = false;
      };
    }

    if (!termId) return undefined;
    let on = true;
    const load = async () => {
      setLoadError(null);
      setLoadingRows(true);
      setAllRows(null);
      try {
        const rows = await getPublishedSchedules(termId);
        if (on) setAllRows(rows);
      } catch (error) {
        if (on) setLoadError(error instanceof Error ? error.message : String(error));
      } finally {
        if (on) setLoadingRows(false);
      }
    };
    void load();
    return () => {
      on = false;
    };
  }, [studentMode, termId]);

  // ---- Filters ---------------------------------------------------------
  const [fSemester, setFSemester] = useState<string>('all');
  const [fSection, setFSection] = useState<string>('all');
  const [fDay, setFDay] = useState<string>('all');
  const [fCourse, setFCourse] = useState<string>('all');
  const [fRoom, setFRoom] = useState<string>('all');
  // Default: one grid per lab room — the other controls are filters. The
  // semester + section layout (parity with the published admin timetable) is
  // still available via the Group by selector.
  const [groupBy, setGroupBy] = useState<LabGroupMode>(studentMode ? 'cohort' : 'room');

  const labRows = useMemo(() => (allRows ?? []).filter(isLabRow), [allRows]);
  const semesterOptions = useMemo(
    () => [...new Set(labRows.map((s) => s.semesterNo))].sort((a, b) => a - b),
    [labRows],
  );
  const sectionOptions = useMemo(
    () => [...new Set(labRows.flatMap(sectionsOfRow))].sort(),
    [labRows],
  );
  const courseOptions = useMemo(
    () => [...new Map(labRows.map((s) => [s.courseCode, s.courseName || s.courseCode])).entries()].sort((a, b) => a[0].localeCompare(b[0])),
    [labRows],
  );
  const roomOptions = useMemo(
    () => [...new Set(labRows.map((s) => s.roomNumber).filter((x): x is string => !!x))].sort(),
    [labRows],
  );
  const dayOptions = useMemo(() => [...new Set(labRows.map((s) => s.dayOfWeek))].sort((a, b) => a - b), [labRows]);

  const filtered = useMemo(
    () =>
      labRows.filter(
        (s) =>
          (fSemester === 'all' || String(s.semesterNo) === fSemester) &&
          (fSection === 'all' || sectionsOfRow(s).includes(fSection)) &&
          (fDay === 'all' || String(s.dayOfWeek) === fDay) &&
          (fCourse === 'all' || s.courseCode === fCourse) &&
          (fRoom === 'all' || s.roomNumber === fRoom),
      ),
    [labRows, fSemester, fSection, fDay, fCourse, fRoom],
  );

  const groups = useMemo(() => groupLabRows(filtered, groupBy), [filtered, groupBy]);

  const activeFilters =
    fSemester !== 'all' || fSection !== 'all' || fDay !== 'all' || fCourse !== 'all' || fRoom !== 'all';
  const resetFilters = () => {
    setFSemester('all');
    setFSection('all');
    setFDay('all');
    setFCourse('all');
    setFRoom('all');
  };

  const contextLabel = studentMode
    ? studentInfo
      ? `Semester ${studentInfo.semesterNo} · ${studentInfo.majorCode} · Section ${studentInfo.sectionName}`
      : 'your cohort'
    : activeTerm
      ? `Published ${termKindLabel(activeTerm)} timetable`
      : 'Published timetable';
  const lunch = lunchLabel || PERSISTED_LUNCH_LABEL;
  // Avoid flashing the empty state before a term has been selected.
  const isLoading = loadingRows || (!studentMode && !termId && !termsChecked);

  // ---- Render ----------------------------------------------------------
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 4 }}>
        <div>
          <h1 style={{ fontSize: 26, fontWeight: 700, color: 'var(--accent)', margin: 0, display: 'flex', alignItems: 'center', gap: 10 }}>
            <FlaskConical size={24} style={{ color: 'var(--primary)' }} /> Lab Timetable
          </h1>
          <p style={{ fontSize: 14, color: 'var(--text-light)', margin: '4px 0 0' }}>
            {studentMode
              ? `Your published weekly lab schedule${studentInfo ? ` · ${contextLabel}` : ''}`
              : `Laboratory sessions in the ${contextLabel.toLowerCase()}`}
          </p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span
            style={{
              fontSize: 10,
              fontWeight: 800,
              letterSpacing: '0.4px',
              textTransform: 'uppercase',
              color: '#059669',
              background: 'rgba(16,185,129,0.12)',
              border: '1px solid rgba(16,185,129,0.3)',
              borderRadius: 999,
              padding: '4px 10px',
              whiteSpace: 'nowrap',
            }}
          >
            Published only
          </span>
          {!studentMode && (
            <div className="relative">
              <select
                aria-label="Academic term"
                value={selectedTermId}
                onChange={(e) => {
                  setSelectedTermId(e.target.value);
                  // Filter options are derived from the selected term. Reset
                  // them so a stale semester/section/day/course/room cannot
                  // hide every lab in the newly selected term.
                  resetFilters();
                }}
                style={{ ...selectStyle, paddingRight: 30 }}
              >
                {termOptions.map((t) => (
                  <option key={t.termId} value={t.termId}>
                    {termOptionLabel(t)}
                    {termsChecked && !publishedByTerm[t.termId] ? ' — no published timetable' : ''}
                  </option>
                ))}
              </select>
              <ChevronDown size={14} className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--text-lighter)' }} />
            </div>
          )}
        </div>
      </div>

      {/* Filters */}
      {!studentMode && (
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: '14px 0 16px' }}>
        <Search size={15} style={{ color: 'var(--text-lighter)' }} />
        <select aria-label="Semester" value={fSemester} onChange={(e) => setFSemester(e.target.value)} style={selectStyle}>
          <option value="all">All semesters</option>
          {semesterOptions.map((n) => (
            <option key={n} value={n}>Semester {n}</option>
          ))}
        </select>
        <select aria-label="Section" value={fSection} onChange={(e) => setFSection(e.target.value)} style={selectStyle}>
          <option value="all">All sections</option>
          {sectionOptions.map((s) => (
            <option key={s} value={s}>Section {s}</option>
          ))}
        </select>
        <select aria-label="Day" value={fDay} onChange={(e) => setFDay(e.target.value)} style={selectStyle}>
          <option value="all">All days</option>
          {dayOptions.map((d) => (
            <option key={d} value={d}>{LAB_DAY_LABELS[d] ?? `Day ${d}`}</option>
          ))}
        </select>
        <select aria-label="Course" value={fCourse} onChange={(e) => setFCourse(e.target.value)} style={selectStyle}>
          <option value="all">All lab courses</option>
          {courseOptions.map(([code, name]) => (
            <option key={code} value={code}>{code} — {name}</option>
          ))}
        </select>
        <select aria-label="Lab room" value={fRoom} onChange={(e) => setFRoom(e.target.value)} style={selectStyle}>
          <option value="all">All lab rooms</option>
          {roomOptions.map((r) => (
            <option key={r} value={r}>{r}</option>
          ))}
        </select>
        <LayoutGrid size={15} style={{ color: 'var(--text-lighter)', marginLeft: 4 }} />
        <select aria-label="Group by" value={groupBy} onChange={(e) => setGroupBy(e.target.value as LabGroupMode)} style={selectStyle}>
          <option value="room">Group by: Lab room</option>
          <option value="cohort">Group by: Semester &amp; section</option>
        </select>
        {activeFilters && (
          <button
            type="button"
            onClick={resetFilters}
            style={{
              border: 'none',
              background: 'var(--surface)',
              color: 'var(--text-light)',
              borderRadius: 'var(--radius-md)',
              fontSize: 12,
              fontWeight: 700,
              padding: '8px 12px',
              cursor: 'pointer',
            }}
          >
            Reset
          </button>
        )}
        <span style={{ marginLeft: 'auto', fontSize: 12, fontWeight: 700, color: 'var(--text-light)' }}>
          {filtered.length} LAB {filtered.length === 1 ? 'session' : 'sessions'}
        </span>
      </div>
      )}

      {/* Body states */}
      {isLoading && (
        <div style={{ fontSize: 12, color: 'var(--text-lighter)', padding: '12px 2px' }}>Loading published lab schedules…</div>
      )}
      {loadError && !isLoading && (
        <div style={{ fontSize: 12, color: 'var(--warning)', padding: '12px 2px' }}>
          Failed to load the published lab timetable — {loadError}
        </div>
      )}
      {!isLoading && !loadError && filtered.length === 0 && (
        <div
          style={{
            border: '1px dashed var(--surface-border)',
            borderRadius: 'var(--radius-lg)',
            padding: '48px 24px',
            textAlign: 'center',
          }}
        >
          <FlaskConical size={30} style={{ color: 'var(--text-lighter)', opacity: 0.6, margin: '0 auto 10px' }} />
          <p style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-light)', margin: 0 }}>No lab schedules available</p>
          <p style={{ fontSize: 12, color: 'var(--text-lighter)', margin: '6px 0 0' }}>
            {activeFilters
              ? 'No LAB sessions match the current filters.'
              : 'The published timetable for this term contains no LAB sessions.'}
          </p>
        </div>
      )}

      {/* One grid per group (lab room by default), shared with the generation workspace Lab Schedules tab */}
      {!isLoading && !loadError && groups.length > 0 && (
        <LabScheduleGrids groups={groups} periodLabels={periodLabels} lunchLabel={lunch} />
      )}

      {/* Published context footer */}
      {!isLoading && !loadError && filtered.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 12, fontSize: 10.5, color: 'var(--text-lighter)', flexWrap: 'wrap' }}>
          <CalendarDays size={12} /> {contextLabel}
          {activeTerm && <span>· {termYearLabel(activeTerm)}</span>}
          {publishedByTerm[termId] && (
            <span>· published {new Date(publishedByTerm[termId]).toLocaleDateString()}</span>
          )}
        </div>
      )}
    </div>
  );
}
