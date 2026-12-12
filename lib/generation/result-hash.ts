// ============================================================================
// lib/generation/result-hash.ts
//
// Deterministic identity for a solved timetable result. The hash is recorded on
// the generation document during persistence. Promotion requires the exact same
// result identity, so a worker that resumes with a different result cannot
// promote rows produced by another solve.
//
// Pure except for node:crypto; no database access.
// ============================================================================

import { createHash } from 'node:crypto';

export interface HashableSchedule {
  _id: string;
  generationId: string;
  generationAttemptId: string;
  teachingAssignmentId: string | null;
  teachingGroupId: string | null;
  dayOfWeek: number;
  startSlotId: string;
  endSlotId: string;
  startPeriodNo: number;
  endPeriodNo: number;
  scheduleStatus: string;
  scheduleType: string;
  meetingType: string | null;
  courseCode: string;
  sectionName: string;
  sectionIds: string[];
  staffIds: string[];
  semesterId: string | null;
  semesterNo: number | null;
}

function canonical(s: HashableSchedule): string {
  return JSON.stringify([
    s._id,
    s.generationId,
    s.generationAttemptId,
    s.teachingAssignmentId ?? null,
    s.teachingGroupId ?? null,
    s.dayOfWeek,
    s.startSlotId,
    s.endSlotId,
    s.startPeriodNo,
    s.endPeriodNo,
    s.scheduleStatus,
    s.scheduleType,
    s.meetingType ?? null,
    s.courseCode,
    s.sectionName,
    [...s.sectionIds].sort(),
    [...s.staffIds].sort(),
    s.semesterId ?? null,
    s.semesterNo ?? null,
  ]);
}

/** SHA-256 over a stable, ordered canonical representation of the result. */
export function computeResultHash(schedules: HashableSchedule[]): string {
  const body = schedules.map(canonical).sort().join('\n');
  return createHash('sha256').update(body, 'utf8').digest('hex');
}
