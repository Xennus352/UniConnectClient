// ============================================================================
// components/shared/terms.ts
//
// Shared helpers for the academic-term filters.
//
// An academic term decides WHICH SEMESTERS it covers:
//
//   • a MIDTERM exam term covers the odd semesters  → 1, 3, 5, 7
//   • a FINAL exam term covers the even semesters    → 2, 4, 6, 8
//   • a REGULAR term (no exam type) covers every semester
//
// Both the admin roll-call view and the admin student list use this rule to
// fill their Semester filter once a Term is picked.
// ============================================================================

import type { AcademicTermRecord } from './api';
import { formatAcademicYear } from '@/lib/academic-year';

/** The semesters of a midterm exam term. */
export const MIDTERM_SEMESTERS = [1, 3, 5, 7];
/** The semesters of a final exam term. */
export const FINAL_SEMESTERS = [2, 4, 6, 8];

export type TermKind = 'MIDTERM' | 'FINAL' | 'REGULAR';

interface TermDescription {
  kind: TermKind;
  /** e.g. "2026-2027" — empty when the id carries no year range. */
  years: string;
}

/** Parses "term-midterm-2026-2027" → { kind: 'MIDTERM', years: '2026-2027' }. */
function describeTermId(termId: string): TermDescription {
  const parts = termId.replace(/^term-/, '').split('-');
  const last = parts[parts.length - 1] ?? '';
  const beforeLast = parts[parts.length - 2] ?? '';
  const years = parts.length >= 3 && /^\d{4}$/.test(beforeLast) && /^\d{4}$/.test(last)
    ? `${beforeLast}-${last}`
    : '';
  const raw = parts.join('-').toUpperCase();
  const kind: TermKind = raw.includes('MIDTERM')
    ? 'MIDTERM'
    : raw.includes('FINAL')
      ? 'FINAL'
      : 'REGULAR';
  return { kind, years };
}

/** "2026-2027" — the display label for a (possibly numeric) academic year. */
export function academicYearLabel(year: number | string | null | undefined): string {
  return formatAcademicYear(year);
}

/** The kind of a term — exam terms carry an exam type, regular terms do not. */
export function termKind(term?: AcademicTermRecord | null): TermKind {
  const label = (term?.examTypeName ?? term?.examTypeId ?? '').toUpperCase();
  if (label.includes('MIDTERM')) return 'MIDTERM';
  if (label.includes('FINAL')) return 'FINAL';
  if (term) return describeTermId(term.termId).kind;
  return 'REGULAR';
}

/**
 * The semesters a term covers.
 * `null` = every semester (a regular term, or no term picked).
 */
export function semestersOfTerm(term?: AcademicTermRecord | null): number[] | null {
  const kind = termKind(term);
  if (kind === 'MIDTERM') return [...MIDTERM_SEMESTERS];
  if (kind === 'FINAL') return [...FINAL_SEMESTERS];
  return null;
}

/**
 * The semesters of a term, limited to the semesters that actually exist.
 * When the term has no published semesters at all (e.g. a Final term without
 * a timetable) the rule itself is returned so the filter is never empty.
 */
export function semestersOfTermIn(
  term: AcademicTermRecord | null | undefined,
  available: number[],
): number[] {
  const rule = semestersOfTerm(term);
  if (!rule) return available;
  const narrowed = available.filter((no) => rule.includes(no));
  return narrowed.length > 0 ? narrowed : rule;
}

/** "Midterm 2026-2027" / "Final 2026-2027" / "Regular". */
export function termLabel(term: AcademicTermRecord): string {
  const kind = termKind(term);
  const span = describeTermId(term.termId).years || academicYearLabel(term.academicYear);
  const name = kind === 'MIDTERM' ? 'Midterm' : kind === 'FINAL' ? 'Final' : 'Regular';
  return span ? `${name} ${span}` : name;
}

/**
 * The label of a term id. Uses the term record when it is known (the exam
 * type decides Midterm / Final) and falls back to the id itself otherwise.
 */
export function termLabelOf(termId: string, terms: AcademicTermRecord[]): string {
  const record = terms.find((t) => t.termId === termId);
  if (record) return termLabel(record);
  const { kind, years } = describeTermId(termId);
  const name = kind === 'MIDTERM' ? 'Midterm' : kind === 'FINAL' ? 'Final' : 'Regular';
  return years ? `${name} ${years}` : name;
}

/**
 * Filter term dropdown options so redundant base terms (no examTypeId) are
 * hidden whenever that academic year already has explicit Midterm/Final exam
 * terms. Sorted newest academic year first, Midterm before Final.
 */
export function filterDisplayTerms(
  terms: AcademicTermRecord[] | null | undefined,
): AcademicTermRecord[] {
  const list = terms ?? [];
  const yearsWithExamTerms = new Set(
    list.filter((t) => Boolean(t.examTypeId)).map((t) => String(t.academicYear)),
  );
  return list
    .filter((t) => Boolean(t.examTypeId) || !yearsWithExamTerms.has(String(t.academicYear)))
    .sort((a, b) => {
      const ya = Number(a.academicYear);
      const yb = Number(b.academicYear);
      if (ya !== yb) return yb - ya;
      const order = (t: AcademicTermRecord) =>
        t.examTypeId ? (t.examTypeId.toLowerCase().includes('final') ? 2 : 1) : 0;
      return order(a) - order(b);
    });
}
