'use client';

// ============================================================================
// components/admin/AdminTimetableGenerationSection.tsx
//
// Admin-role timetable generation hub.
//
// Unlike the lecturer+HOD flow, an administrator does NOT create or wait for a
// generation lobby — they pick the academic year and exam type, create a draft
// generation directly (POST /api/generations, admin-allowed), and immediately
// open the shared workspace to click Generate. Holds the same invariants as
// the HOD UI: publish is explicit, schedules stay DRAFT until published.
// ============================================================================

import { useCallback, useEffect, useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import { formatGenerationFailureForAdmin } from '@/lib/generation/failure-diagnostics';
import {
  apiFetch,
  getExamTypes,
  getGenerations,
  getCurrentStaffOptional,
} from '@/components/shared/api';
import type {
  AcademicTermRecord,
  ExamTypeResponse,
  GenerationSessionResponse,
  StaffRecord,
} from '@/components/shared/api';
import { toast } from 'sonner';
import {
  CalendarCog, ChevronDown, Loader2, AlertTriangle, RefreshCw, Plus, Play,
  CheckCircle2, XCircle, Clock, Trash2, Eye, CalendarDays,
} from 'lucide-react';
import { deleteGeneration, createGeneration } from '@/components/shared/api';
import { getCurrentAcademicYear, formatAcademicYear } from '@/lib/academic-year';
import ConfirmDialog from '@/components/shared/ConfirmDialog';

// The shared workspace lives in the 6.5k-line lecturer `sections.tsx` module.
// Loading it lazily keeps the admin hub (list + create) from compiling and
// parsing that entire module up front; it is fetched only when Review opens.
const SharedTimetableWorkspace = dynamic(
  () => import('@/components/lecturer/sections').then((m) => m.SharedTimetableWorkspace),
  {
    ssr: false,
    loading: () => (
      <div className="flex flex-col items-center justify-center py-24 gap-3">
        <Loader2 size={22} className="animate-spin" style={{ color: 'var(--primary)' }} />
        <div style={{ fontSize: 13, color: 'var(--text-lighter)' }}>Loading timetable workspace…</div>
      </div>
    ),
  },
);

const EXAM_TYPE_OPTIONS = [
  { examTypeId: 'exam-type-midterm', label: 'Midterm Exam' },
  { examTypeId: 'exam-type-final', label: 'Final Exam' },
];

const STATUS_META: Record<string, { label: string; bg: string; color: string; icon: typeof Clock }> = {
  PENDING: { label: 'Draft', bg: 'rgba(59,130,246,0.12)', color: '#2563eb', icon: Clock },
  QUEUED: { label: 'Queued', bg: 'rgba(59,130,246,0.12)', color: '#2563eb', icon: Clock },
  GENERATING: { label: 'Generating…', bg: 'rgba(217,119,6,0.12)', color: '#b45309', icon: Loader2 },
  COMPLETED: { label: 'Completed', bg: 'rgba(22,163,74,0.12)', color: '#16a34a', icon: CheckCircle2 },
  PUBLISHED: { label: 'Published', bg: 'rgba(147,51,234,0.12)', color: '#9333ea', icon: CheckCircle2 },
  FAILED: { label: 'Failed', bg: 'rgba(220,38,38,0.12)', color: '#dc2626', icon: XCircle },
};

export default function AdminTimetableGenerationSection() {
  const [terms, setTerms] = useState<AcademicTermRecord[] | null>(null);
  const [examTypes, setExamTypes] = useState<ExamTypeResponse[]>([]);
  const [selectedAcademicYear, setSelectedAcademicYear] = useState<number | null>(null);
  const [selectedExamTypeId, setSelectedExamTypeId] = useState<string>('exam-type-midterm');
  const [generations, setGenerations] = useState<GenerationSessionResponse[] | null>(null);
  const [workspaceGenerationId, setWorkspaceGenerationId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [loading, setLoading] = useState(true);
  const [creatingError, setCreatingError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // undefined = loading; null = admin has no staff profile (allowed)
  const [staff, setStaff] = useState<StaffRecord | null | undefined>(undefined);
  const [deleteTarget, setDeleteTarget] = useState<GenerationSessionResponse | null>(null);

  // Load terms + exam types + (optionally) the staff profile
  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const [termList, types, staffRecord] = await Promise.all([
          apiFetch<AcademicTermRecord[]>('/api/terms'),
          getExamTypes(),
          getCurrentStaffOptional().catch(() => null),
        ]);
        if (!alive) return;
        setTerms(termList);
        setExamTypes(types);
        setStaff(staffRecord);
        const years = [...new Set(termList.map((t) => t.academicYear))].sort((a, b) => b - a);
        // Default to the actual current academic year (Nov 1 → Oct 31), not
        // the highest configured year. Fall back to the highest if the current
        // year has no exam terms yet.
        const currentAcademicYear = getCurrentAcademicYear();
        const current = years.includes(currentAcademicYear)
          ? currentAcademicYear
          : years[0] ?? null;
        setSelectedAcademicYear(current);
        const preferred =
          types.find((t) => t.examTypeId === 'exam-type-midterm') ?? types[0];
        setSelectedExamTypeId(preferred?.examTypeId ?? 'exam-type-midterm');
      } catch (e) {
        if (!alive) return;
        setError(e instanceof Error ? e.message : 'Could not load academic terms');
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  // Terms that carry an exam type can be used for generation; legacy rows
  // without one are ignored for selection (they still appear in /admin/timetable).
  const examTerms = useMemo(
    () => (terms ?? []).filter((t) => typeof t.examTypeId === 'string' && t.examTypeId.length > 0),
    [terms],
  );

  const availableYears = useMemo(
    () => [...new Set(examTerms.map((t) => t.academicYear))].sort((a, b) => b - a),
    [examTerms],
  );

  const availableExamTypes = useMemo(
    () => EXAM_TYPE_OPTIONS.filter((o) => examTypes.some((t) => t.examTypeId === o.examTypeId) || examTerms.some((t) => t.examTypeId === o.examTypeId)),
    [examTypes, examTerms],
  );

  // Deterministic resolution: the term for (academicYear, examTypeId) exactly.
  const resolvedTerm = useMemo(() => {
    if (selectedAcademicYear == null) return null;
    return (
      examTerms.find(
        (t) => t.academicYear === selectedAcademicYear && t.examTypeId === selectedExamTypeId,
      ) ?? null
    );
  }, [examTerms, selectedAcademicYear, selectedExamTypeId]);

  // Existing generations for the resolved term (drafts and history)
  useEffect(() => {
    if (!resolvedTerm) return;
    let alive = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the previous term's list must be cleared while the new one loads
    setGenerations(null);
    getGenerations(resolvedTerm.termId)
      .then((list) => {
        if (alive) setGenerations(list);
      })
      .catch(() => {
        if (alive) setGenerations([]);
      });
    return () => {
      alive = false;
    };
  }, [resolvedTerm]);

  // PHASE_2G118 — while any generation is queued or running for this term,
  // refresh the list so it flips to Completed/Failed on its own.
  const anyInFlight = useMemo(
    () =>
      (generations ?? []).some(
        (g) => g.status === 'GENERATING' || (g.status === 'PENDING' && g.jobState === 'QUEUED'),
      ),
    [generations],
  );
  useEffect(() => {
    if (!resolvedTerm || !anyInFlight) return;
    const id = setInterval(() => {
      getGenerations(resolvedTerm.termId).then((list) => setGenerations(list)).catch(() => {});
    }, 3000);
    return () => clearInterval(id);
  }, [resolvedTerm, anyInFlight]);

  const handleCreateDraft = async () => {
    if (!resolvedTerm || creating) return;
    setCreating(true);
    setCreatingError(null);
    try {
      const created = await createGeneration({ termId: resolvedTerm.termId });
      setGenerations((prev) => [created, ...(prev ?? [])]);
      setWorkspaceGenerationId(created.generationId);
      toast.success('Draft generation created');
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Could not create the generation draft';
      setCreatingError(message);
      toast.error(message);
    } finally {
      setCreating(false);
    }
  };

  const handleOpen = useCallback((generationId: string) => {
    setWorkspaceGenerationId(generationId);
  }, []);

  const handleDelete = useCallback((g: GenerationSessionResponse) => {
    setDeleteTarget(g);
  }, []);

  const confirmDeleteGeneration = useCallback(async () => {
    const target = deleteTarget;
    if (!target) return;
    try {
      await deleteGeneration(target.generationId);
      setGenerations((prev) => (prev ?? []).filter((x) => x.generationId !== target.generationId));
      toast.success('Generation deleted');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not delete generation');
    } finally {
      setDeleteTarget(null);
    }
  }, [deleteTarget]);

  // ---------------- Workspace view ----------------
  if (workspaceGenerationId) {
    if (staff === undefined) {
      return (
        <div className="flex flex-col items-center justify-center py-24 gap-3">
          <Loader2 size={22} className="animate-spin" style={{ color: 'var(--primary)' }} />
          <div style={{ fontSize: 13, color: 'var(--text-lighter)' }}>Loading staff profile…</div>
        </div>
      );
    }
    return (
      <SharedTimetableWorkspace
        key={workspaceGenerationId}
        generationId={workspaceGenerationId}
        onBack={() => {
          setWorkspaceGenerationId(null);
          if (resolvedTerm) {
            getGenerations(resolvedTerm.termId).then(setGenerations).catch(() => {});
          }
        }}
        onNotFound={(goneId) => {
          setGenerations((prev) => (prev ?? []).filter((g) => g.generationId !== goneId));
          setWorkspaceGenerationId(null);
          toast.error('That generation no longer exists');
        }}
        staff={staff}
        initialExamTypeId={selectedExamTypeId}
      />
    );
  }

  // ---------------- Hub view ----------------
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4, flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h1 className="flex items-center gap-2" style={{ fontSize: 26, fontWeight: 700, color: 'var(--accent)', margin: 0 }}>
            <CalendarCog size={22} style={{ color: 'var(--primary)' }} /> Timetable Generation
          </h1>
          <p style={{ fontSize: 14, color: 'var(--text-light)', margin: '4px 0 0' }}>
            Create and manage {formatAcademicYear(getCurrentAcademicYear())} timetable drafts, then publish them explicitly
          </p>
        </div>
      </div>

      {loading ? (
        <div className="flex flex-col items-center justify-center py-24 gap-3">
          <Loader2 size={22} className="animate-spin" style={{ color: 'var(--primary)' }} />
          <div style={{ fontSize: 13, color: 'var(--text-lighter)' }}>Loading timetable generation…</div>
        </div>
      ) : error ? (
        <div
          className="flex items-center gap-2 px-4 py-3 mt-4"
          style={{ borderRadius: 'var(--radius-md)', background: 'rgba(239,68,68,0.1)', border: '1.5px solid rgba(239,68,68,0.3)', color: 'var(--danger)', fontSize: 12.5 }}
        >
          <AlertTriangle size={14} className="shrink-0" />
          <span className="flex-1">{error}</span>
          <button
            onClick={() => window.location.reload()}
            className="btn btn-ghost btn-xs gap-1.5 cursor-pointer"
            style={{ color: 'var(--primary)' }}
          >
            <RefreshCw size={12} /> Retry
          </button>
        </div>
      ) : (
        <>
          {/* Academic year + exam type selection */}
          <div
            className="grid gap-4 mt-5"
            style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))' }}
          >
            <div
              className="bg-base-100"
              style={{
                borderRadius: 'var(--radius-lg)',
                border: '1px solid var(--surface-border)',
                boxShadow: 'var(--shadow-sm)',
                padding: '18px 20px',
              }}
            >
              <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--accent)', marginBottom: 8 }}>
                Academic Year
              </label>
              <div className="relative">
                <select
                  value={selectedAcademicYear ?? ''}
                  onChange={(e) => setSelectedAcademicYear(Number(e.target.value))}
                  className="appearance-none cursor-pointer w-full"
                  style={{
                    fontSize: 13,
                    fontWeight: 600,
                    padding: '9px 30px 9px 12px',
                    borderRadius: 'var(--radius-md)',
                    border: '1.5px solid var(--surface-border)',
                    background: 'var(--divider)',
                    color: 'var(--text)',
                    outline: 'none',
                  }}
                >
                  {availableYears.map((y) => (
                    <option key={y} value={y}>
                      {formatAcademicYear(y)}
                    </option>
                  ))}
                </select>
                <ChevronDown size={14} className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--text-lighter)' }} />
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-lighter)', marginTop: 8 }}>
                Semester scopes follow the selected exam type: Midterm → Semesters 1, 3, 5, 7 · Final → Semesters 2, 4, 6
              </div>
            </div>

            <div
              className="bg-base-100"
              style={{
                borderRadius: 'var(--radius-lg)',
                border: '1px solid var(--surface-border)',
                boxShadow: 'var(--shadow-sm)',
                padding: '18px 20px',
              }}
            >
              <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--accent)', marginBottom: 8 }}>
                Examination Term
              </label>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {availableExamTypes.map((t) => (
                  <button
                    key={t.examTypeId}
                    onClick={() => setSelectedExamTypeId(t.examTypeId)}
                    className="cursor-pointer"
                    style={{
                      padding: '9px 16px',
                      borderRadius: 'var(--radius-md)',
                      fontSize: 13,
                      fontWeight: 600,
                      border: selectedExamTypeId === t.examTypeId ? '1.5px solid var(--primary)' : '1.5px solid var(--secondary)',
                      background: selectedExamTypeId === t.examTypeId ? 'linear-gradient(135deg, var(--primary), var(--primary-dark))' : 'var(--divider)',
                      color: selectedExamTypeId === t.examTypeId ? '#fff' : 'var(--text-light)',
                      transition: 'all 0.15s',
                    }}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
              {resolvedTerm ? (
                <div style={{ fontSize: 11, color: 'var(--text-lighter)', marginTop: 8 }}>
                  Term id: <code>{resolvedTerm.termId}</code>
                </div>
              ) : (
                <div style={{ fontSize: 11, color: 'var(--warning)', marginTop: 8 }}>
                  No examination term configured for this combination. Run scripts/setup-academic-years.dynamic.js first.
                </div>
              )}
            </div>
          </div>

          {/* Draft creation + history */}
          <div
            className="bg-base-100 mt-4"
            style={{
              borderRadius: 'var(--radius-lg)',
              border: '1px solid var(--surface-border)',
              boxShadow: 'var(--shadow-sm)',
              overflow: 'hidden',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 22px', borderBottom: '1px solid var(--surface)', gap: 12, flexWrap: 'wrap' }}>
              <div className="flex items-center gap-2">
                <CalendarDays size={16} style={{ color: 'var(--primary)' }} />
                <div>
                  <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--accent)' }}>
                    {resolvedTerm ? `${formatAcademicYear(selectedAcademicYear)} · ${selectedExamTypeId === 'exam-type-midterm' ? 'Midterm' : 'Final'}` : 'No term selected'}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-lighter)' }}>Generate this scope alone — no lobby or HOD join required</div>
                </div>
              </div>
              <button
                onClick={handleCreateDraft}
                disabled={!resolvedTerm || creating}
                className="btn btn-sm gap-1.5 border-none text-white cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                style={{ background: 'linear-gradient(var(--primary), var(--primary-dark))' }}
              >
                {creating ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
                Create draft generation
              </button>
            </div>

            {creatingError && (
              <div style={{ padding: '10px 22px', fontSize: 12, color: 'var(--danger)', borderBottom: '1px solid var(--surface)', background: 'rgba(239,68,68,0.06)' }}>
                {creatingError}
              </div>
            )}

            <div style={{ padding: '8px 22px 18px' }}>
              {generations === null ? (
                <div style={{ padding: '18px 0', fontSize: 13, color: 'var(--text-lighter)', display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Loader2 size={14} className="animate-spin" /> Loading generations…
                </div>
              ) : generations.length === 0 ? (
                <div style={{ padding: '22px 0', textAlign: 'center', fontSize: 13, color: 'var(--text-lighter)' }}>
                  No generations for this term yet. Click “Create draft generation” to start one.
                </div>
              ) : (() => {
                const activityMs = (g: GenerationSessionResponse) => {
                  const raw = g.updatedAt ?? g.finishedAt ?? g.createdAt;
                  const ms = raw ? new Date(raw).getTime() : 0;
                  return Number.isFinite(ms) ? ms : 0;
                };
                const sortedGenerations = [...generations].sort((a, b) => activityMs(b) - activityMs(a));
                const recentlyGenerated = sortedGenerations
                  .filter((g) => g.status === 'COMPLETED' || g.status === 'PUBLISHED' || Boolean(g.updatedAt))
                  .slice(0, 3);
                return (
                  <>
                    {recentlyGenerated.length > 0 && (
                      <div
                        style={{
                          marginTop: 8,
                          marginBottom: 14,
                          padding: '12px 14px',
                          borderRadius: 'var(--radius-md)',
                          background: 'rgba(40, 114, 161, 0.06)',
                          border: '1px solid rgba(40, 114, 161, 0.22)',
                        }}
                      >
                        <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--primary)', textTransform: 'uppercase', letterSpacing: '0.4px', marginBottom: 8 }}>
                          Recently Generated
                        </div>
                        <div style={{ display: 'grid', gap: 8 }}>
                          {recentlyGenerated.map((g, idx) => {
                            const updatedTs = g.updatedAt ?? g.finishedAt ?? g.createdAt;
                            const updater = g.updatedByName || g.generatedByStaffNo || g.updatedByRole || g.generatedByRole || null;
                            return (
                              <div
                                key={`recent-${g.generationId}`}
                                className="flex items-center justify-between gap-3"
                                style={{
                                  padding: '8px 10px',
                                  borderRadius: 'var(--radius-sm)',
                                  background: 'var(--base-100)',
                                  border: '1px solid var(--surface-border)',
                                }}
                              >
                                <div style={{ minWidth: 0, flex: 1 }}>
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--accent)' }}>
                                      {g.academicYear ?? formatAcademicYear(selectedAcademicYear)} · {g.termId}
                                    </span>
                                    {idx === 0 && (
                                      <span
                                        style={{
                                          fontSize: 10,
                                          fontWeight: 700,
                                          padding: '2px 7px',
                                          borderRadius: 999,
                                          background: 'rgba(16,185,129,0.14)',
                                          color: '#059669',
                                        }}
                                      >
                                        Latest
                                      </span>
                                    )}
                                  </div>
                                  <div style={{ fontSize: 11, color: 'var(--text-light)', marginTop: 2 }}>
                                    Updated {new Date(updatedTs).toLocaleString()}
                                    {updater ? ` · by ${updater}` : ''}
                                  </div>
                                </div>
                                <button
                                  onClick={() => handleOpen(g.generationId)}
                                  className="btn btn-xs btn-outline gap-1 cursor-pointer shrink-0"
                                  style={{ color: 'var(--primary)' }}
                                >
                                  <Eye size={12} />
                                  {g.status === 'PUBLISHED' ? 'View' : 'Review'}
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                    <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                      {sortedGenerations.map((g, idx) => {
                        // PHASE_2G118 — an explicitly queued draft (or a regenerate
                        // waiting on the background worker) is "Queued", not a plain draft.
                        const effectiveStatus = g.status === 'PENDING' && g.jobState === 'QUEUED' ? 'QUEUED' : g.status;
                        const meta = STATUS_META[effectiveStatus] ?? STATUS_META.PENDING;
                        const Icon = meta.icon;
                        const isPublished = g.status === 'PUBLISHED';
                        const updatedTs = g.updatedAt ?? g.finishedAt ?? null;
                        return (
                          <li
                            key={g.generationId}
                            className="flex items-center gap-3 py-3"
                            style={{ borderBottom: '1px solid var(--divider)' }}
                          >
                            <span
                              className="shrink-0 flex items-center gap-1.5"
                              style={{
                                fontSize: 11,
                                fontWeight: 700,
                                padding: '4px 10px',
                                borderRadius: 20,
                                background: meta.bg,
                                color: meta.color,
                                minWidth: 92,
                                justifyContent: 'center',
                              }}
                            >
                              <Icon size={12} />
                              {meta.label}
                            </span>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="truncate" style={{ fontSize: 13, fontWeight: 600, color: 'var(--accent)' }}>
                                  {g.academicYear ?? formatAcademicYear(selectedAcademicYear)} · {g.termId}
                                </span>
                                {idx === 0 && updatedTs && (
                                  <span
                                    style={{
                                      fontSize: 10,
                                      fontWeight: 700,
                                      padding: '2px 7px',
                                      borderRadius: 999,
                                      background: 'rgba(40,114,161,0.12)',
                                      color: 'var(--primary)',
                                    }}
                                  >
                                    Recently Updated
                                  </span>
                                )}
                              </div>
                              <div style={{ fontSize: 11, color: 'var(--text-lighter)' }}>
                                Created {new Date(g.createdAt).toLocaleString()}
                                {g.generatedByStaffNo
                                  ? ` · by ${g.generatedByStaffNo}`
                                  : g.generatedByRole
                                    ? ` · by ${g.generatedByRole}`
                                    : ''}
                              </div>
                              {updatedTs && (
                                <div style={{ fontSize: 11, color: 'var(--text-light)', marginTop: 1 }}>
                                  Updated {new Date(updatedTs).toLocaleString()}
                                  {g.updatedByName ? ` · by ${g.updatedByName}` : ''}
                                  {g.updatedByRole ? ` (${g.updatedByRole})` : ''}
                                </div>
                              )}
                              {g.status === 'FAILED' && (() => {
                                const diag = formatGenerationFailureForAdmin({
                                  noveltyErrorCode: g.noveltyErrorCode,
                                  failureReport: g.failureReport,
                                  lastError: g.lastError,
                                });
                                return (
                                  <div
                                    data-failure-code={diag.code}
                                    style={{
                                      marginTop: 4,
                                      fontSize: 11.5,
                                      color: '#dc2626',
                                      lineHeight: 1.35,
                                    }}
                                  >
                                    <strong>{diag.label}:</strong> {diag.message}{' '}
                                    <span style={{ color: 'var(--text-lighter)' }}>{diag.action}</span>
                                  </div>
                                );
                              })()}
                            </div>
                            <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                              <button
                                onClick={() => handleOpen(g.generationId)}
                                className="btn btn-xs btn-outline gap-1.5 cursor-pointer"
                                style={{ color: 'var(--primary)' }}
                              >
                                {g.status === 'COMPLETED' || g.status === 'PUBLISHED' ? <Eye size={12} /> : <Play size={12} />}
                                {g.status === 'PUBLISHED' ? 'View' : g.status === 'COMPLETED' ? 'Review' : 'Open'}
                              </button>
                              {!isPublished && g.status !== 'GENERATING' && (
                                <button
                                  onClick={() => handleDelete(g)}
                                  className="btn btn-xs btn-ghost gap-1.5 cursor-pointer"
                                  style={{ color: 'var(--danger)' }}
                                  title="Delete draft generation"
                                >
                                  <Trash2 size={12} />
                                </button>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                );
              })()}
            </div>
          </div>
        </>
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete generation"
        message={
          deleteTarget ? (
            <>
              Delete the <b>{deleteTarget.academicYear}</b> generation and its draft schedules?
              This cannot be undone.
            </>
          ) : (
            ''
          )
        }
        confirmLabel="Delete"
        tone="danger"
        onConfirm={confirmDeleteGeneration}
        onClose={() => setDeleteTarget(null)}
      />
    </div>
  );
}