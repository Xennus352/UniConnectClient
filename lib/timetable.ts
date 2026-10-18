import 'server-only';

// Timetable-domain helpers (schedules, generations) ported from the Spring Boot
// backend. Curriculum-domain helpers (courses, meeting requirements, time slots,
// teaching assignments/groups) live in `lib/curriculum.ts` and are reused here.
//
// Route handlers import these instead of re-joining the JPA entity graph.

import { collection, COL } from './mongo';
import { type StudentRow } from './academic';
import { iso, type TermRow } from './curriculum';
import type {
  GenerationScopeSemester,
  GenerationSessionResponse,
  GenerationStatus,
  ScheduleResponse,
  ScheduleStatus,
  ScheduleType,
  MeetingType,
} from '@/components/shared/api';
// ---------------------------------------------------------------------------
// Row shapes
// ---------------------------------------------------------------------------

/** GenerationStatus enum from the old Spring entity. */
export const GENERATION_STATUSES = new Set<GenerationStatus>([
  'PENDING',
  'GENERATING',
  'COMPLETED',
  'FAILED',
  'PUBLISHED',
]);

export interface GenerationRow {
  _id: string;
  termId: string;
  generatedByStaffId: string;
  status: GenerationStatus;
  startedAt?: Date | string | null;
  publishedAt?: Date | string | null;
  finishedAt?: Date | string | null;
  createdAt?: Date | string;
  /** Per-semester scope: { [semesterId]: sectionId[] } (was scopeJson). */
  scope?: Record<string, string[]>;
  failureReport?: string | null;
}

export interface ClassScheduleRow {
  _id: string;
  generationId: string;
  termId?: string;
  teachingAssignmentId?: string | null;
  teachingGroupId?: string | null;
  dayOfWeek: number;
  startSlotId: string;
  endSlotId: string;
  scheduleStatus?: ScheduleStatus;
  scheduleType?: ScheduleType;
  meetingType?: MeetingType | null;
  roomId?: string | null;
  courseCode?: string;
  courseName?: string;
  sectionName?: string;
  sectionIds?: string[];
  sections?: string[];
  staffName?: string;
  staffIds?: string[];
  staffNames?: string[];
  semesterNo?: number;
  startPeriodNo?: number;
  endPeriodNo?: number;
  roomNumber?: string | null;
  building?: string | null;
  createdAt?: Date | string;
}

// ---------------------------------------------------------------------------
// DTO mappers
// ---------------------------------------------------------------------------

export function generationToDto(
  row: GenerationRow,
  staffNo: string,
  terms: Map<string, TermRow>
): GenerationSessionResponse {
  const year = terms.get(row.termId)?.academicYear;
  return {
    generationId: row._id,
    termId: row.termId,
    academicYear: year != null ? String(year) : '',
    generatedByStaffId: row.generatedByStaffId,
    generatedByStaffNo: staffNo,
    status: row.status,
    startedAt: iso(row.startedAt),
    publishedAt: iso(row.publishedAt),
    finishedAt: iso(row.finishedAt),
    createdAt: iso(row.createdAt) ?? '',
    failureReport: row.failureReport ?? null,
  };
}

export function scheduleToDto(
  row: ClassScheduleRow,
  slotTimes: Map<string, { periodNo: number; startTime: string; endTime: string }>
): ScheduleResponse {
  const start = slotTimes.get(row.startSlotId);
  const end = slotTimes.get(row.endSlotId);
  const staffNames = row.staffNames?.length ? row.staffNames : row.staffName ? [row.staffName] : [];
  const sections = row.sections?.length ? row.sections : row.sectionName ? [row.sectionName] : [];
  return {
    scheduleId: row._id,
    generationId: row.generationId,
    teachingAssignmentId: row.teachingAssignmentId ?? null,
    teachingGroupId: row.teachingGroupId ?? null,
    courseCode: row.courseCode ?? '',
    courseName: row.courseName ?? '',
    staffName: row.staffName ?? staffNames.join(', '),
    sectionName: row.sectionName ?? sections.join(', '),
    semesterNo: row.semesterNo ?? 0,
    dayOfWeek: row.dayOfWeek,
    startSlotId: row.startSlotId,
    startPeriodNo: row.startPeriodNo ?? start?.periodNo ?? 0,
    startTime: start?.startTime ?? '',
    endSlotId: row.endSlotId,
    endPeriodNo: row.endPeriodNo ?? end?.periodNo ?? 0,
    endTime: end?.endTime ?? '',
    scheduleStatus: row.scheduleStatus ?? 'PENDING',
    scheduleType: row.scheduleType ?? 'COURSE',
    meetingType: row.meetingType ?? null,
    sections,
    staffNames,
    roomId: row.roomId ?? null,
    roomNumber: row.roomNumber ?? null,
    building: (row.building as ScheduleResponse['building']) ?? null,
    roomType: null,
    createdAt: iso(row.createdAt) ?? '',
  };
}

/** Load every time slot keyed by `_id` for schedule DTOs. */
export async function loadSlotTimes(): Promise<
  Map<string, { periodNo: number; startTime: string; endTime: string }>
> {
  const rows = await collection<{ _id: string; periodNo: number; startTime: string; endTime: string }>(
    COL.timeSlots
  )
    .find({})
    .toArray();
  return new Map(rows.map((s) => [s._id, { periodNo: s.periodNo, startTime: s.startTime, endTime: s.endTime }]));
}

/** StaffNo lookup for generation DTOs. */
export async function loadStaffNos(staffIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(staffIds.filter(Boolean))];
  if (ids.length === 0) return new Map();
  const rows = await collection<{ _id: string; staffNo: string }>(COL.staff)
    .find({ _id: { $in: ids } })
    .toArray();
  return new Map(rows.map((s) => [s._id, s.staffNo]));
}

// ---------------------------------------------------------------------------
// Generation scope (port of TimetableGenerationService.getGenerationScope)
// ---------------------------------------------------------------------------

/**
 * Mid/Final exam parity from the exam-type name: 1 = Mid, 0 = Final, null when
 * no exam type is supplied. Anything else is rejected, as in `resolveParity`.
 */
export async function resolveParity(
  examTypeId: string | undefined
): Promise<{ ok: true; parity: number | null } | { ok: false; message: string }> {
  if (!examTypeId) return { ok: true, parity: null };
  const examType = await collection<{ _id: string; examTypeName?: string }>(COL.examTypes).findOne({
    _id: examTypeId,
  });
  if (!examType) return { ok: false, message: 'Exam type not found' };
  const name = (examType.examTypeName ?? '').toLowerCase();
  if (!name.includes('mid') && !name.includes('final')) {
    return {
      ok: false,
      message: "Only 'Mid Term' or 'Final Term' exam types can drive timetable generation",
    };
  }
  return { ok: true, parity: name.includes('mid') ? 1 : 0 };
}

/** Mid-term section restriction: semesters 5+ use A, B, CT (not C). */
function midTermAllowedSections(semesterNo: number): Set<string> | null {
  if (semesterNo >= 5) return new Set(['A', 'B', 'CT']);
  return null;
}

export async function generationScope(
  examTypeId: string | undefined
): Promise<{ ok: true; scope: GenerationScopeSemester[] } | { ok: false; message: string }> {
  const parityResult = await resolveParity(examTypeId);
  if (!parityResult.ok) return parityResult;
  const { parity } = parityResult;
  const isMidTerm = parity === 1;

  const [masterSections, allSemesters] = await Promise.all([
    collection<{ _id: string; sectionName: string }>(COL.sections)
      .find({})
      .sort({ sectionName: 1 })
      .toArray(),
    collection<{ _id: string; semesterNo: number }>(COL.semesters)
      .find({})
      .sort({ semesterNo: 1 })
      .toArray(),
  ]);

  const scope: GenerationScopeSemester[] = [];
  for (const s of allSemesters) {
    if (parity !== null && s.semesterNo % 2 !== parity) continue;
    const midtermAllowed = isMidTerm ? midTermAllowedSections(s.semesterNo) : null;
    const sections = masterSections
      // CT is a 5th+ semester section, so it is excluded from semesters 1-2.
      .filter((sec) => (s.semesterNo <= 2 ? sec.sectionName !== 'CT' : true))
      .filter((sec) => midtermAllowed === null || midtermAllowed.has(sec.sectionName))
      .map((sec) => ({ sectionId: sec._id, sectionName: sec.sectionName }));
    scope.push({ semesterId: s._id, semesterNo: s.semesterNo, sections });
  }
  return { ok: true, scope };
}

// ---------------------------------------------------------------------------
// Cohort size (used by room-capacity checks)
// ---------------------------------------------------------------------------

/** Number of students in a section (optionally filtered to one semester). */
export async function sectionCohortSize(sectionId: string, semesterId?: string): Promise<number> {
  const filter: Record<string, unknown> = { sectionId };
  if (semesterId) filter.semesterId = semesterId;
  return collection<StudentRow>(COL.students).countDocuments(filter);
}

// ---------------------------------------------------------------------------
// Edit-time conflict detection (port of ClassScheduleService.validateNoConflicts)
// ---------------------------------------------------------------------------

export type SlotTimes = Map<string, { periodNo: number; startTime: string; endTime: string }>;

function periodRange(row: ClassScheduleRow, slots: SlotTimes): [number, number] {
  const start = row.startPeriodNo ?? slots.get(row.startSlotId)?.periodNo ?? 0;
  const end = row.endPeriodNo ?? slots.get(row.endSlotId)?.periodNo ?? start;
  return [start, end];
}

function intersects(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const value of small) if (large.has(value)) return true;
  return false;
}

const staffKeys = (row: ClassScheduleRow) =>
  new Set(row.staffIds?.length ? row.staffIds : row.staffNames?.length ? row.staffNames : row.staffName ? [row.staffName] : []);

const sectionKeys = (row: ClassScheduleRow) =>
  new Set(
    row.sectionIds?.length
      ? row.sectionIds
      : row.sections?.length
        ? row.sections
        : row.sectionName
          ? [row.sectionName]
          : []
  );

/**
 * Conflicts the candidate schedule would create against `others` (all schedules of
 * the same generation). A lecturer may not teach two overlapping sessions, and a
 * section may not attend two overlapping sessions. Cancelled rows are ignored.
 *
 * Lecturer clashes are treated as hard blocks, matching the Spring service.
 */
export function findScheduleConflicts(
  candidate: ClassScheduleRow,
  others: ClassScheduleRow[],
  slots: SlotTimes
): string[] {
  const messages: string[] = [];
  const [start, end] = periodRange(candidate, slots);
  const staff = staffKeys(candidate);
  const sections = sectionKeys(candidate);

  for (const other of others) {
    if (other._id === candidate._id) continue;
    if ((other.scheduleStatus ?? 'PENDING') === 'CANCELLED') continue;
    if (other.dayOfWeek !== candidate.dayOfWeek) continue;
    const [otherStart, otherEnd] = periodRange(other, slots);
    if (start > otherEnd || otherStart > end) continue;

    if (intersects(staff, staffKeys(other))) {
      messages.push(
        `Lecturer clash: ${other.staffName ?? 'a lecturer'} already teaches ` +
          `${other.courseCode ?? 'a class'} on day ${candidate.dayOfWeek} at the same period`
      );
    } else if (intersects(sections, sectionKeys(other))) {
      messages.push(
        `Section clash: ${other.sectionName ?? 'a section'} already has ` +
          `${other.courseCode ?? 'a class'} on day ${candidate.dayOfWeek} at the same period`
      );
    }
  }
  return messages;
}
