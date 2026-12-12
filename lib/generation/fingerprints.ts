// ============================================================================
// lib/generation/fingerprints.ts
//
// PHASE 29 — Comparable configuration and solver-input fingerprints.
//
// Two separate canonical SHA-256 fingerprints:
//   • configFingerprintV1: academicYear, examTypeId, termId, semester scope,
//     section scope, and theatreCapacity.
//   • inputFingerprintV1: complete solver-relevant input state (semesters,
//     sections, timeSlots, assignments, meeting requirements, durations,
//     elective flags, combined groups, theatreCapacity).
//
// Pure functions: no database access.
// ============================================================================

import { createHash } from 'node:crypto';
import type { SolverInput } from '../timetable/solver.ts';
import type { ComparablePlacement } from './diversity.ts';

export const CONFIG_FINGERPRINT_VERSION = 1;
export const INPUT_FINGERPRINT_VERSION = 1;

export interface SemesterScopeEntry {
  semesterId: string;
  semesterNo?: number | null;
  sectionIds: string[];
}

function sha256Canonical(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

export function computeConfigFingerprintV1(params: {
  academicYear: number | string | null;
  examTypeId: string | null;
  termId: string | null;
  semesters: SemesterScopeEntry[];
  theatreCapacity?: number | null;
}): string {
  const normalizedSemesters = [...params.semesters]
    .map((s) => ({
      semesterId: String(s.semesterId),
      semesterNo: typeof s.semesterNo === 'number' ? s.semesterNo : null,
      sectionIds: [...new Set((s.sectionIds ?? []).map(String))].sort(),
    }))
    .sort((a, b) => a.semesterId.localeCompare(b.semesterId));

  return sha256Canonical({
    version: CONFIG_FINGERPRINT_VERSION,
    academicYear: params.academicYear != null ? String(params.academicYear) : null,
    examTypeId: params.examTypeId ?? null,
    termId: params.termId ?? null,
    theatreCapacity:
      typeof params.theatreCapacity === 'number' && Number.isFinite(params.theatreCapacity)
        ? Math.floor(params.theatreCapacity)
        : null,
    semesters: normalizedSemesters,
  });
}

export function computeInputFingerprintV1(
  input: SolverInput,
  theatreCapacity: number | null,
): string {
  const semesters = [...input.semesters.entries()]
    .map(([semesterId, sem]) => ({
      semesterId,
      semesterNo: sem.semesterNo ?? null,
    }))
    .sort((a, b) => a.semesterId.localeCompare(b.semesterId));

  const sections = [...input.sections.entries()]
    .map(([sectionId, sec]) => ({
      sectionId,
      sectionName: sec.sectionName ?? null,
    }))
    .sort((a, b) => a.sectionId.localeCompare(b.sectionId));

  const timeSlots = [...input.timeSlots]
    .map((s) => ({
      periodNo: s.periodNo,
      displayOrder: s.displayOrder ?? s.periodNo,
    }))
    .sort((a, b) => a.displayOrder - b.displayOrder || a.periodNo - b.periodNo);

  const assignments = [...input.assignments]
    .map((a) => ({
      id: a._id,
      courseId: a.courseId,
      courseCode: a.course?.courseCode ?? null,
      isRequired: Boolean(a.course?.isRequired),
      semesterId: a.course?.semesterId ?? null,
      sectionId: a.sectionId,
      staffId: a.staffId,
      status: a.assignmentStatus ?? null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const requirements = [...input.requirementsByCourse.entries()]
    .map(([courseId, reqs]) => ({
      courseId,
      meetings: [...reqs]
        .map((r) => ({
          meetingType: r.meetingType,
          sessionsPerWeek: r.sessionsPerWeek,
          periodsPerSession: r.periodsPerSession,
        }))
        .sort(
          (a, b) =>
            String(a.meetingType).localeCompare(String(b.meetingType)) ||
            a.sessionsPerWeek - b.sessionsPerWeek ||
            a.periodsPerSession - b.periodsPerSession,
        ),
    }))
    .sort((a, b) => a.courseId.localeCompare(b.courseId));

  const groups = [...input.groupMembersByGroup.entries()]
    .map(([groupId, members]) => ({
      groupId,
      memberIds: members.map((m) => m.assignment._id).sort(),
      sectionIds: [...new Set(members.map((m) => m.assignment.sectionId))].sort(),
    }))
    .sort((a, b) => a.groupId.localeCompare(b.groupId));

  return sha256Canonical({
    version: INPUT_FINGERPRINT_VERSION,
    theatreCapacity:
      typeof theatreCapacity === 'number' && Number.isFinite(theatreCapacity)
        ? Math.floor(theatreCapacity)
        : null,
    semesters,
    sections,
    timeSlots,
    assignments,
    requirements,
    groups,
  });
}

/**
 * Legacy compatibility signature derivable from persisted schedule rows when a
 * historical generation predates persisted config/input fingerprints.
 */
export function computeLegacyUniverseSignatureV1(rows: ComparablePlacement[]): string {
  const units = rows
    .filter((r) => r.scheduleType === 'COURSE')
    .map((r) =>
      JSON.stringify([
        r.courseCode ?? null,
        r.meetingType ?? null,
        r.semesterId ?? r.semesterNo ?? null,
        [...(r.sectionIds ?? [])].sort().join('+'),
        r.endPeriodNo - r.startPeriodNo + 1,
        r.electiveGroup ?? null,
      ]),
    )
    .sort();
  return sha256Canonical({ version: 1, units });
}

export function buildScopeKey(configFingerprint: string, inputFingerprint: string): string {
  return `${configFingerprint}|${inputFingerprint}`;
}
