// ============================================================================
// lib/terms.ts
// Shared helpers for choosing which academic term a timetable view opens
// with.
//
// Every term row carries `status: 'ACTIVE' | 'UPCOMING' | 'INACTIVE'`. The
// academic-year rollover keeps the date-derived current year ACTIVE, the next
// year UPCOMING and earlier years INACTIVE, so a future examination window is
// never mistaken for the current teaching term. `/api/terms` sorts by academic
// year descending, so "the first ACTIVE term" without this helper could still
// be an exam window that holds no courses and no teaching assignments.
//
// Picking such a term makes every timetable surface look empty and makes
// generation fail with "No courses or teaching assignments found for the
// selected term, semesters and sections". Regular terms (no exam type) are
// the ones that carry the teaching assignments, so they win by default.
// ============================================================================

import type { AcademicTermRecord } from '@/components/shared/api';

export type DefaultTermLike = Pick<AcademicTermRecord, 'termId' | 'academicYear' | 'status'> & {
  examTypeId?: string | null;
};

/**
 * Return the term a timetable view should default to, or `null` when there
 * are no terms at all.
 *
 * Order of preference:
 *   1. the newest ACTIVE regular term (no exam type) — the one that holds the
 *      teaching assignments,
 *   2. the newest ACTIVE term of any kind (only regular terms are missing),
 *   3. the newest term overall (nothing is ACTIVE).
 */
export function pickDefaultTerm<T extends DefaultTermLike>(terms: T[] | null | undefined): T | null {
  const list = (terms ?? []).filter((t) => t && t.termId);
  if (list.length === 0) return null;

  const active = list.filter((t) => t.status === 'ACTIVE');
  const regular = active.filter((t) => !t.examTypeId);
  const pool = regular.length > 0 ? regular : active.length > 0 ? active : list;

  return [...pool].sort((a, b) => (b.academicYear ?? 0) - (a.academicYear ?? 0))[0];
}
