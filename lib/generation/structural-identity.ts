// ============================================================================
// lib/generation/structural-identity.ts
//
// PHASE 29 — Versioned canonical structural identity for timetable novelty.
//
// Included dimensions:
//   scheduleType, meetingType, courseCode, sorted sectionIds, semester,
//   assignment/group id, duration, electiveGroup, dayOfWeek, startPeriodNo,
//   endPeriodNo.
//
// Explicitly excluded:
//   MongoDB _id, generationId, generationAttemptId, roomId/roomNumber,
//   staffIds/staffName, database row order.
//
// Pure function: no database access. Never generates an identity for empty or
// non-array placement lists.
// ============================================================================

import { createHash } from 'node:crypto';
import type { ComparablePlacement } from './diversity.ts';

export const STRUCTURAL_IDENTITY_VERSION = 1;
export const EMPTY_SHA256_HEX =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export interface StructuralPlacementV1 {
  scheduleType: string;
  meetingType: string | null;
  courseCode: string | null;
  sections: string;
  semester: string | number | null;
  assignmentOrGroupId: string | null;
  duration: number;
  electiveGroup: string | null;
  dayOfWeek: number;
  startPeriodNo: number;
  endPeriodNo: number;
}

export interface StructuralIdentityV1 {
  version: number;
  identity: string;
  identity16: string;
  rowCount: number;
  placementCount: number;
}

export function extractStructuralPlacementV1(row: ComparablePlacement): StructuralPlacementV1 {
  const sections = [...(row.sectionIds ?? [])].sort().join('+');
  const duration = row.endPeriodNo - row.startPeriodNo + 1;
  const assignmentOrGroupId = row.teachingAssignmentId ?? row.teachingGroupId ?? null;
  const semester = row.semesterId ?? row.semesterNo ?? null;

  return {
    scheduleType: row.scheduleType,
    meetingType: row.meetingType ?? null,
    courseCode: row.courseCode ?? null,
    sections,
    semester,
    assignmentOrGroupId,
    duration,
    electiveGroup: row.electiveGroup ?? null,
    dayOfWeek: row.dayOfWeek,
    startPeriodNo: row.startPeriodNo,
    endPeriodNo: row.endPeriodNo,
  };
}

/**
 * Compute deterministic SHA-256 structural identity over normalized, sorted
 * placement rows. Throws on empty or non-array inputs so an uncomputable
 * identity can never be treated as novel.
 */
export function computeStructuralIdentityV1(rows: ComparablePlacement[]): StructuralIdentityV1 {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error('invalid_identity: cannot compute structural identity for empty or non-array rows');
  }

  const lines = rows
    .map((r) => {
      const k = extractStructuralPlacementV1(r);
      return JSON.stringify([
        k.scheduleType,
        k.meetingType,
        k.courseCode,
        k.sections,
        k.semester,
        k.assignmentOrGroupId,
        k.duration,
        k.electiveGroup,
        k.dayOfWeek,
        k.startPeriodNo,
        k.endPeriodNo,
      ]);
    })
    .sort();

  const identity = createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex');
  if (identity === EMPTY_SHA256_HEX) {
    throw new Error('invalid_identity: degenerate empty hash');
  }

  return {
    version: STRUCTURAL_IDENTITY_VERSION,
    identity,
    identity16: identity.slice(0, 16),
    rowCount: rows.length,
    placementCount: lines.length,
  };
}
