import 'server-only';

// Timetable-domain helpers (schedules, generations) ported from the Spring Boot
// backend. Curriculum-domain helpers (courses, meeting requirements, time slots,
// teaching assignments/groups) live in `lib/curriculum.ts` and are reused here.
//
// Route handlers import these instead of re-joining the JPA entity graph.

import { collection, COL } from './mongo';
import { formatAcademicYear } from './academic-year';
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
  /** ID of the user who initiated the generation.
   * For HOD-led generations this is the staff profile _id (COL.staff).
   * For admin-led generations this is the user account _id (COL.users).
   * These are different ID spaces — never look this up in COL.staff without
   * first checking generatedByRole. Never an empty string. */
  generatedByStaffId: string | null;
  /** Role of the initiator: 'hod' for HOD-led generations, 'admin' for
   * system-admin-led generations. Determines which collection to query for
   * display info: COL.staff for 'hod', COL.users for 'admin'. */
  generatedByRole: 'hod' | 'admin' | null;
  status: GenerationStatus;
  startedAt?: Date | string | null;
  publishedAt?: Date | string | null;
  finishedAt?: Date | string | null;
  createdAt?: Date | string;
  updatedAt?: Date | string | null;
  updatedByStaffId?: string | null;
  updatedByRole?: 'hod' | 'admin' | null;
  updatedByName?: string | null;
  /** Per-semester scope: { [semesterId]: sectionId[] } (was scopeJson). */
  scope?: Record<string, string[]>;
  failureReport?: string | null;
  /** Attempt ID assigned when the generation was claimed for solving. */
  generationAttemptId?: string | null;
  /** Unsigned 32-bit cryptographically secure random seed persisted at creation. */
  randomSeed?: number | null;
  /** PHASE 29 — canonical structural identity & comparability fingerprints. */
  structuralIdentity?: string | null;
  configFingerprint?: string | null;
  inputFingerprint?: string | null;
  noveltyErrorCode?: string | null;
  /** PHASE_2G118 — job/dispatch projection exposed read-only for UI status. */
  jobId?: string | null;
  jobSequence?: number | null;
  jobState?: string | null;
  queuedAt?: Date | string | null;
  attemptStartedAt?: Date | string | null;
  expectedScheduleCount?: number | null;
  persistedScheduleCount?: number | null;
  persistenceStatus?: string | null;
  lastError?: string | null;
}

export interface ClassScheduleRow {
  _id: string;
  generationId: string;
  generationAttemptId?: string | null;
  termId?: string;
  semesterId?: string | null;
  teachingAssignmentId?: string | null;
  teachingGroupId?: string | null;
  /** The course this schedule delivers (canonical id). */
  courseId?: string | null;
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
  roomType?: 'CLASS' | 'LAB' | 'THEATRE' | null;
  roomFloor?: number | null;
  roomCapacity?: number | null;
  cohortSize?: number | null;
  capacityStatus?: 'KNOWN' | 'UNKNOWN' | null;
  createdAt?: Date | string;
  /**
   * Fence of the generation mutation that created this manual row. Used for
   * compensation and audit; solver-produced rows do not have it.
   */
  manualMutationFence?: number | null;
}

// ---------------------------------------------------------------------------
// DTO mappers
// ---------------------------------------------------------------------------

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
    roomType: (row.roomType as ScheduleResponse['roomType']) ?? null,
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

/** StaffNo lookup for generation DTOs (HOD-led: queries COL.staff). */
export async function loadStaffNos(staffIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(staffIds.filter(Boolean))];
  if (ids.length === 0) return new Map();
  const rows = await collection<{ _id: string; staffNo: string }>(COL.staff)
    .find({ _id: { $in: ids } })
    .toArray();
  return new Map(rows.map((s) => [s._id, s.staffNo]));
}

/** Display info for a generation initiator.
 * HOD-led: staffNo + staffName from COL.staff.
 * Admin-led: email/name from COL.users.
 * Legacy/null: null fields.
 */
export interface GenerationInitiatorInfo {
  staffNo: string | null;   // COL.staff.staffNo (HOD-led only)
  staffName: string | null; // COL.staff.staffName (HOD) or COL.users.email/name (admin)
}

/** Resolve display info for a single generation initiator.
 * Uses generatedByRole to choose COL.staff vs COL.users.
 * Never queries COL.staff with an admin user ID.
 */
export async function loadGenerationInitiatorInfo(row: GenerationRow): Promise<GenerationInitiatorInfo> {
  if (!row.generatedByStaffId) {
    return { staffNo: null, staffName: null };
  }

  if (row.generatedByRole === 'admin') {
    const user = await collection<{ _id: string; email: string; name?: string }>(COL.users)
      .findOne({ _id: row.generatedByStaffId });
    if (user) {
      return { staffNo: null, staffName: user.name || user.email };
    }
    return { staffNo: null, staffName: null };
  }

  // Default (hod or legacy null role): query COL.staff
  const staff = await collection<{ _id: string; staffNo: string; staffName: string }>(COL.staff)
    .findOne({ _id: row.generatedByStaffId });
  if (staff) {
    return { staffNo: staff.staffNo, staffName: staff.staffName };
  }
  return { staffNo: null, staffName: null };
}

/** Batch-resolve display info for multiple generation initiators.
 * Separates HOD-led and admin-led rows to query the correct collection.
 */
export async function loadGenerationInitiatorInfos(
  rows: GenerationRow[]
): Promise<Map<string, GenerationInitiatorInfo>> {
  const result = new Map<string, GenerationInitiatorInfo>();

  const hodIds = rows
    .filter((r) => r.generatedByRole === 'hod' && r.generatedByStaffId)
    .map((r) => r.generatedByStaffId!);
  const adminIds = rows
    .filter((r) => r.generatedByRole === 'admin' && r.generatedByStaffId)
    .map((r) => r.generatedByStaffId!);

  if (hodIds.length > 0) {
    const staffRows = await collection<{ _id: string; staffNo: string; staffName: string }>(
      COL.staff
    )
      .find({ _id: { $in: hodIds } })
      .toArray();
    const staffMap = new Map(
      staffRows.map((s) => [s._id, { staffNo: s.staffNo, staffName: s.staffName }])
    );
    for (const id of hodIds) {
      result.set(id, staffMap.get(id) ?? { staffNo: null, staffName: null });
    }
  }

  if (adminIds.length > 0) {
    const userRows = await collection<{ _id: string; email: string; name?: string }>(
      COL.users
    )
      .find({ _id: { $in: adminIds } })
      .toArray();
    const userMap = new Map(
      userRows.map((u) => [u._id, { staffNo: null, staffName: u.name || u.email }])
    );
    for (const id of adminIds) {
      result.set(id, userMap.get(id) ?? { staffNo: null, staffName: null });
    }
  }

  // Legacy/unknown roles with a staffId but no role: try COL.staff, fall back to null
  for (const row of rows) {
    if (row.generatedByStaffId && !result.has(row.generatedByStaffId)) {
      result.set(row.generatedByStaffId, { staffNo: null, staffName: null });
    }
  }

  return result;
}

/** Build a GenerationSessionResponse from a GenerationRow and resolved initiator info. */
export function generationToDto(
  row: GenerationRow,
  initiator: GenerationInitiatorInfo,
  terms: Map<string, TermRow>
): GenerationSessionResponse {
  const year = terms.get(row.termId)?.academicYear;
  return {
    generationId: row._id,
    termId: row.termId,
    academicYear: formatAcademicYear(year),
    generatedByStaffId: row.generatedByStaffId,
    generatedByRole: row.generatedByRole,
    generatedByStaffNo: initiator.staffName ?? initiator.staffNo ?? '',
    status: row.status,
    // An exam term names the exam type that drives its scope; a base term does
    // not, and its scope comes from the generation's own frozen scope.
    examTypeId: terms.get(row.termId)?.examTypeId ?? null,
    startedAt: iso(row.startedAt),
    publishedAt: iso(row.publishedAt),
    finishedAt: iso(row.finishedAt),
    createdAt: iso(row.createdAt) ?? '',
    updatedAt: iso(row.updatedAt) ?? null,
    updatedByStaffId: row.updatedByStaffId ?? null,
    updatedByRole: row.updatedByRole ?? null,
    updatedByName: row.updatedByName ?? null,
    failureReport: row.failureReport ?? null,
    // PHASE_2G118 — read-only dispatch/progress projection. Optional for
    // backward compatibility; HTTP clients polling /api/generations/{id} use
    // these to render honest QUEUED/SOLVING/PERSISTING states without a
    // push channel.
    jobId: row.jobId ?? null,
    jobSequence: row.jobSequence ?? null,
    jobState: row.jobState ?? null,
    queuedAt: iso(row.queuedAt) ?? null,
    attemptStartedAt: iso(row.attemptStartedAt) ?? null,
    expectedScheduleCount: row.expectedScheduleCount ?? null,
    persistedScheduleCount: row.persistedScheduleCount ?? null,
    persistenceStatus: row.persistenceStatus ?? null,
    lastError: row.lastError ?? null,
    structuralIdentity: row.structuralIdentity ?? null,
    noveltyErrorCode: row.noveltyErrorCode ?? null,
  };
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

/**
 * Semesters that exclude the CT section from offered scope entirely. CT is a
 * 5th+ semester section; semesters 1, 2 and 3 do not offer it.
 */
function sectionExcludedFromOffer(semesterNo: number, sectionName: string): boolean {
  return semesterNo <= 3 && sectionName === 'CT';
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
      // CT is a 5th+ semester section, so it is excluded from semesters 1-3.
      .filter((sec) => !sectionExcludedFromOffer(s.semesterNo, sec.sectionName))
      .filter((sec) => midtermAllowed === null || midtermAllowed.has(sec.sectionName))
      .map((sec) => ({ sectionId: sec._id, sectionName: sec.sectionName }));
    scope.push({ semesterId: s._id, semesterNo: s.semesterNo, sections });
  }
  return { ok: true, scope };
}

/**
 * The scope a generation was actually generated with, in the same shape the
 * scope endpoint returns.
 *
 * The persisted scope is authoritative: an exam term names its exam type, but
 * a base term can be generated with any subset of the semesters, so the scope
 * that was frozen with the generation is the only exact source. Returns null
 * when the generation has no persisted scope (a draft that was never run).
 */
export async function generationScopeForGeneration(
  generationId: string
): Promise<GenerationScopeSemester[] | null> {
  const gen = await collection<GenerationRow>(COL.generationSessions).findOne({
    _id: generationId,
  });
  const scopeMap = gen?.scope;
  if (!scopeMap || Object.keys(scopeMap).length === 0) return null;

  const semesterIds = Object.keys(scopeMap);
  const sectionIds = [...new Set(Object.values(scopeMap).flat())];

  const [semesters, sections] = await Promise.all([
    collection<{ _id: string; semesterNo: number }>(COL.semesters)
      .find({ _id: { $in: semesterIds } })
      .toArray(),
    collection<{ _id: string; sectionName: string }>(COL.sections)
      .find({ _id: { $in: sectionIds } })
      .toArray(),
  ]);
  const semesterById = new Map(semesters.map((s) => [s._id, s]));
  const sectionById = new Map(sections.map((s) => [s._id, s]));

  return semesterIds
    .map((semesterId): GenerationScopeSemester | null => {
      const semester = semesterById.get(semesterId);
      if (!semester) return null;
      return {
        semesterId,
        semesterNo: semester.semesterNo,
        sections: (scopeMap[semesterId] ?? [])
          .map((sectionId) => {
            const section = sectionById.get(sectionId);
            return section ? { sectionId, sectionName: section.sectionName } : null;
          })
          .filter((s): s is { sectionId: string; sectionName: string } => !!s),
      };
    })
    .filter((s): s is GenerationScopeSemester => !!s)
    .sort((a, b) => a.semesterNo - b.semesterNo);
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
