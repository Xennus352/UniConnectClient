'use client';

import type {
  SectionRoomRecord,
  SectionRoomSource,
  SectionRoomUpdate,
} from '@/lib/section-rooms';

export type { SectionRoomRecord, SectionRoomSource, SectionRoomUpdate };

export interface LoginResult {
  role: string;
  email: string;
  name: string;
  path: string;
}

/** Gender recorded on the student profile. `null` = not specified. */
export type StudentGender = 'MALE' | 'FEMALE';

export interface StudentRecord {
  studentId: string;
  userId: string;
  email: string;
  majorId: string;
  majorCode: string;
  semesterId: string;
  semesterNo: number;
  sectionId: string;
  sectionName: string;
  termId: string;
  academicYear: number;
  rollNo: string;
  studentName: string;
  phoneNo: string | null;
  address: string | null;
  batchYear: number | null;
  gender: StudentGender | null;
}

export interface StaffRecord {
  staffId: string;
  userId: string;
  staffNo: string;
  staffName: string;
  phoneNo: string | null;
  batchYear: number | null;
  address: string | null;
  unitId: string;
  unitName: string;
  joinedAt: string | null;
  leftDate: string | null;
  positions: string[];
}

export interface AttendanceRecord {
  attendanceId: string;
  sessionId: string;
  studentId: string;
  rollNo: string;
  studentName: string;
  attendanceStatus: 'PRESENT' | 'ABSENT';
  remark: string | null;
  markedAt: string | null;
  markedByStaffId: string | null;
}

export interface ClassSessionRecord {
  sessionId: string;
  scheduleId: string;
  courseCode: string;
  sectionName: string;
  sessionDate: string;
  sessionStatus: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface ScheduleRecord {
  scheduleId: string;
  generationId: string;
  teachingAssignmentId: string | null;
  courseCode: string;
  courseName?: string;
  staffName: string;
  staffNames?: string[];
  sectionName: string;
  sections?: string[];
  semesterNo?: number;
  dayOfWeek: number;
  startSlotId: string;
  startPeriodNo: number;
  /** Wall-clock start of the session (present on published schedules). */
  startTime?: string;
  endSlotId: string;
  endPeriodNo: number;
  /** Wall-clock end of the session (present on published schedules). */
  endTime?: string;
  scheduleStatus: string;
  scheduleType: string;
  meetingType?: MeetingType | null;
  // Room allocation (see docs/mongodb-schema.md §4).
  roomId?: string | null;
  roomNumber?: string | null;
  building?: Building | null;
  roomType?: RoomType | null;
}

export interface UserRecord {
  userId: string;
  email: string;
  roleName: 'SYSTEM_ADMIN' | 'STAFF' | 'STUDENT';
  isActive: boolean;
  registrationStatus: string;
  lastLogin: string | null;
  createdAt: string | null;
}

export interface MajorRecord {
  majorId: string;
  unitId: string;
  unitCode: string;
  majorCode: string;
  majorName: string;
}

export interface OrganizationalUnitRecord {
  unitId: string;
  unitCode: string;
  unitName: string;
  unitType: string;
  description: string | null;
}

export interface SectionRecord {
  sectionId: string;
  sectionName: string;
}

export interface SemesterRecord {
  semesterId: string;
  semesterNo: number;
}

export interface AcademicTermRecord {
  termId: string;
  academicYear: number;
  startDate: string | null;
  endDate: string | null;
  status: string;
  /** Present for examination terms (midterm/final); null otherwise. */
  examTypeId?: string | null;
  /** The name of the exam type ("Midterm" / "Final"); null for regular terms. */
  examTypeName?: string | null;
}

/** Room kinds — a LECTURE session belongs in a CLASS room, a LAB session in a LAB room, combined classes may use a THEATRE. */
export type RoomType = 'CLASS' | 'LAB' | 'PRACTICAL_LAB' | 'LANGUAGE_LAB' | 'THEATRE';
/** Campus buildings. */
export type Building = 'MAIN' | 'NEW';

export interface RoomRecord {
  roomId: string;
  roomNumber: string;
  roomType: RoomType;
  building: Building;
  capacity: number;
  /** false = structurally present but not schedulable. */
  isActive: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ResultBatchRecord {
  batchId: string;
  termId: string;
  academicYear: number;
  examTypeId: string;
  examTypeName: string;
  semesterId: string;
  semesterNo: number;
  uploadedByStaffId: string;
  uploadedByStaffNo: string;
  uploadedType: string;
  sourceFileName: string;
  totalFiles: number;
  matchedFiles: number;
  failedFiles: number;
  status: string;
  uploadedAt: string;
  publishedAt: string | null;
}

export interface ResultDocumentRecord {
  resultDocumentId: string;
  batchId: string;
  examTypeName: string;
  studentId: string;
  rollNo: string;
  studentName: string;
  pdfFileName: string;
  storageObjectPath: string;
  releaseStatus: string;
  blockedReason: string | null;
  viewedAt: string | null;
  downloadedAt: string | null;
}

export async function backendLogin(email: string, password: string): Promise<LoginResult> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.message || `Login failed (${res.status})`);
    }
    return res.json();
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('Request timed out — the university server took too long to respond. Please try again.');
    }
    if (err instanceof TypeError) {
      throw new Error('Cannot reach the university server. Check your connection and try again.');
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function backendLogout(): Promise<void> {
  await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
}

const API_TIMEOUT_MS = 60000;
// Timetable generation dispatch runs synchronous scope validation against the
// remote university database before handing the solve to a background worker.
// On degraded database days that validation alone can outlive the general 60s
// budget even though generation itself succeeds server-side right after — so
// the start call gets its own generous budget (same rationale as uploads).
const GENERATION_TIMEOUT_MS = 5 * 60 * 1000;
// Bulk imports run one row at a time against the (remote) university server and
// can take several minutes for large spreadsheets. The general 60s timeout would
// abort the request while the server keeps inserting rows, leaving the UI to
// report a failure even though every row was actually created. Uploads therefore
// use a much larger budget so the response is awaited to completion.
const UPLOAD_TIMEOUT_MS = 20 * 60 * 1000;

export async function apiFetch<T>(path: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const { signal: callerSignal, timeoutMs, ...initRest } = init ?? {};
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs ?? API_TIMEOUT_MS);
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, controller.signal])
    : controller.signal;
  try {
    const res = await fetch(path, {
      ...initRest,
      signal,
      headers: { 'Content-Type': 'application/json', ...(initRest.headers || {}) },
    });
    if (res.status === 401) {
      await backendLogout();
      if (typeof window !== 'undefined') {
        window.location.href = '/';
      }
      throw new Error('Session expired — please sign in again');
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const message =
        typeof err?.message === 'string' && err.message.trim().length > 0
          ? err.message
          : `Server error (${res.status})`;
      throw new Error(message);
    }
    const text = await res.text();
    return text ? (JSON.parse(text) as T) : (undefined as T);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('Request timed out — the university server took too long to respond. Please try again.');
    }
    if (err instanceof TypeError) {
      throw new Error('Cannot reach the university server. Check your connection and try again.');
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

export interface ImportErrorRow {
  row: number;
  message: string;
}

export interface ImportResult {
  created: number;
  errors: ImportErrorRow[];
}

export async function uploadExcel<T = ImportResult>(path: string, file: File): Promise<T> {
  const formData = new FormData();
  formData.append('file', file);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
  try {
    const res = await fetch(path, {
      method: 'POST',
      body: formData,
      signal: controller.signal,
    });
    if (res.status === 401) {
      await backendLogout();
      if (typeof window !== 'undefined') {
        window.location.href = '/';
      }
      throw new Error('Session expired — please sign in again');
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.message || `Upload failed (${res.status})`);
    }
    const text = await res.text();
    return text ? (JSON.parse(text) as T) : (undefined as T);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('Upload timed out — please try again');
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

export function bulkDeleteUsers(userIds: string[]): Promise<void> {
  return apiFetch<void>('/api/users/bulk-delete', {
    method: 'POST',
    body: JSON.stringify({ userIds }),
  });
}

export function deleteUser(userId: string): Promise<void> {
  return apiFetch<void>(`/api/users/${userId}`, {
    method: 'DELETE',
  });
}

export function updateUser(
  userId: string,
  fields: { email?: string; isActive?: boolean },
): Promise<UserRecord> {
  return apiFetch(`/api/users/${userId}`, {
    method: 'PATCH',
    body: JSON.stringify(fields),
  });
}

const STAFF_IMPORT_TYPES: Record<string, string> = {
  lecturers: 'LECTURER',
  'student-affairs': 'STUDENT_AFFAIRS',
  finance: 'FINANCE',
  'administrative-officers': 'ADMINISTRATIVE',
};

export function importUsersExcel(target: string, file: File): Promise<ImportResult> {
  if (target === 'students') {
    return uploadExcel('/api/students/import', file);
  }
  const importType = STAFF_IMPORT_TYPES[target] ?? target;
  return uploadExcel(`/api/staff/import?type=${encodeURIComponent(importType)}`, file);
}

export interface MarkAttendanceEntry {
  studentId: string;
  attendanceStatus: 'PRESENT' | 'ABSENT';
  remark?: string;
  /** PRESENT: actual contiguous attended range (inside the schedule span).
   *  ABSENT: omit both. Attended periods are derived server-side. */
  attendanceStartSlotId?: string | null;
  attendanceEndSlotId?: string | null;
}

export function markAttendance(sessionId: string, entries: MarkAttendanceEntry[]): Promise<AttendanceRecord[]> {
  return apiFetch(`/api/attendance/${sessionId}/mark`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entries }),
  });
}

/** Edit one existing attendance row (same session+student row is updated). */
export function updateAttendance(
  attendanceId: string,
  body: {
    attendanceStatus: 'PRESENT' | 'ABSENT';
    remark?: string;
    attendanceStartSlotId?: string | null;
    attendanceEndSlotId?: string | null;
  }
): Promise<AttendanceRecord> {
  return apiFetch(`/api/attendance/${attendanceId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// ============================================================================
// Roll Call History (submitted attendance, dynamic calculation)
// ============================================================================

export interface RollCallHistorySlotTime {
  slotId: string;
  startTime: string;
  endTime: string;
}

export interface RollCallHistorySchedule {
  courseId: string | null;
  courseCode: string | null;
  courseName: string | null;
  semesterNo: number | null;
  sectionNames: string[];
  sharedDelivery: boolean;
  slots: RollCallHistorySlotTime[];
}

export interface RollCallHistorySession {
  sessionId: string;
  sessionDate: string;
  dayOfWeek: string;
  startTime: string;
  endTime: string;
  scheduledPeriods: number;
  scheduleId: string;
}

export interface RollCallHistoryCell {
  attendanceId: string | null;
  sessionId: string;
  status: 'PRESENT' | 'ABSENT' | null;
  attendedPeriods: number;
  scheduledPeriods: number;
  attendanceStartSlotId: string | null;
  attendanceEndSlotId: string | null;
  remark: string | null;
  markedByStaffName: string | null;
}

export interface RollCallHistoryStudent {
  studentId: string;
  rollNo: string;
  studentName: string;
  attendance: RollCallHistoryCell[]; // aligned with sessions[] order
  totalScheduledPeriods: number;
  totalAttendedPeriods: number;
  attendancePercentage: number;
}

export interface RollCallHistoryResponse {
  schedule: RollCallHistorySchedule;
  sessions: RollCallHistorySession[];
  students: RollCallHistoryStudent[];
}

export async function getRollCallHistory(
  courseCode: string,
  semesterNo: number,
  sectionName: string,
  fromDate: string,
  toDate: string,
  options: { termId?: string | null; allTerms?: boolean } = {}
): Promise<RollCallHistoryResponse> {
  const termId = options.termId ?? null;
  const qs = `courseCode=${encodeURIComponent(courseCode)}` +
    `&semesterNo=${semesterNo}` +
    `&sectionName=${encodeURIComponent(sectionName)}` +
    `&fromDate=${encodeURIComponent(fromDate)}` +
    `&toDate=${encodeURIComponent(toDate)}` +
    (termId ? `&termId=${encodeURIComponent(termId)}` : '') +
    (options.allTerms ? '&scope=all' : '');
  const [resp, offset] = await Promise.all([
    apiFetch<RollCallHistoryResponse>(`/api/rollcall/history?${qs}`),
    rollCallClockOffset(),
  ]);
  if (!resp || offset === 0) return resp;
  // Re-anchor server-shifted start/end onto the real 09:00-16:00 wall clock.
  return {
    ...resp,
    schedule: {
      ...resp.schedule,
      slots: (resp.schedule?.slots ?? []).map((t) => ({
        ...t,
        startTime: shiftTimeOf(t.startTime, offset),
        endTime: shiftTimeOf(t.endTime, offset),
      })),
    },
    sessions: (resp.sessions ?? []).map((s) => ({
      ...s,
      startTime: shiftTimeOf(s.startTime, offset),
      endTime: shiftTimeOf(s.endTime, offset),
    })),
  };
}

/** Delete a CLASS_SESSION and all attendance rows belonging to it. */
export function deleteRollCallSession(sessionId: string): Promise<void> {
  return apiFetch(`/api/rollcall/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  });
}

// ============================================================================
// Roll Call (lecturer) — latest PUBLISHED timetable only
// ============================================================================

export interface RollCallSchedule {
  scheduleId: string;
  dayOfWeek: number;
  dayName: string;
  startTime: string;
  endTime: string;
  periodCount: number;
  courseCode: string;
  courseName: string;
  semesterNo: number | null;
  /** Academic term the schedule belongs to (admin filter); null when unknown. */
  termId: string | null;
  sectionNames: string[];
  sharedDelivery: boolean;
  /** Major the course belongs to (joined from `courses`); null when unknown. */
  majorCode: string | null;
  todaySessionId: string | null;
  todaySessionCompleted: boolean;
}

export interface RollCallSlot {
  slotId: string;
  periodNo: number;
  startTime: string;
  endTime: string;
}

export interface RollCallStudent {
  studentId: string;
  rollNo: string;
  studentName: string;
  attendanceId: string | null;
  attendanceStatus: string | null;
  remark: string | null;
  /** Contiguous expansion of the stored actual range (UI checkbox state). */
  attendedSlotIds: string[];
  attendedPeriods: number;
}

export interface RollCallStudentsResponse {
  scheduleId: string;
  courseId: string | null;
  courseCode: string | null;
  courseName: string | null;
  semesterId: string | null;
  semesterNo: number | null;
  sectionNames: string[];
  scheduledPeriods: number;
  slots: RollCallSlot[];
  studentCount: number;
  students: RollCallStudent[];
}

/**
 * Published roll-call schedules. `all: true` (admin only) returns every
 * published schedule instead of the signed-in staff member's own timetable.
 */
export async function getRollCallMySchedule(
  options: { all?: boolean } = {}
): Promise<RollCallSchedule[]> {
  const path = options.all ? '/api/rollcall/my-schedule?scope=all' : '/api/rollcall/my-schedule';
  const [list, offset] = await Promise.all([
    apiFetch<RollCallSchedule[]>(path),
    rollCallClockOffset(),
  ]);
  if (!Array.isArray(list) || offset === 0) return list;
  // Re-anchor server-shifted start/end onto the real 09:00-16:00 wall clock.
  return list.map((s) => ({
    ...s,
    startTime: shiftTimeOf(s.startTime, offset),
    endTime: shiftTimeOf(s.endTime, offset),
  }));
}

export function ensureRollCallSession(scheduleId: string, sessionDate?: string): Promise<ClassSessionRecord> {
  return apiFetch('/api/rollcall/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(sessionDate ? { scheduleId, sessionDate } : { scheduleId }),
  });
}

export async function getRollCallStudents(
  scheduleId: string,
  sessionId?: string
): Promise<RollCallStudentsResponse> {
  const q = sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : '';
  const [resp, offset] = await Promise.all([
    apiFetch<RollCallStudentsResponse>(`/api/rollcall/students?scheduleId=${encodeURIComponent(scheduleId)}${q}`),
    rollCallClockOffset(),
  ]);
  if (!resp || offset === 0 || !Array.isArray(resp.slots)) return resp;
  // Re-anchor server-shifted slot times onto the real 09:00-16:00 wall clock.
  return {
    ...resp,
    slots: resp.slots.map((sl) => ({
      ...sl,
      startTime: shiftTimeOf(sl.startTime, offset),
      endTime: shiftTimeOf(sl.endTime, offset),
    })),
  };
}

export function isBackendError(e: unknown): boolean {
  return e instanceof Error;
}

// ============================================================================
// Timetable generation & shared draft workspace
// ============================================================================

export type GenerationStatus = 'PENDING' | 'GENERATING' | 'COMPLETED' | 'FAILED' | 'PUBLISHED';
export type LobbyStatus = 'OPEN' | 'GENERATING' | 'COMPLETED' | 'CANCELLED';
export type ScheduleStatus = 'PENDING' | 'CONFIRMED' | 'CANCELLED';
export type ScheduleType = 'COURSE' | 'LMS' | 'ASSIGNMENT' | 'BREAK';
export type MeetingType = 'LECTURE' | 'LAB' | 'PRACTICAL' | 'LISTENING';
export type AssignmentStatus = 'PENDING' | 'ACTIVE' | 'COMPLETED' | 'CANCELLED';

export const MEETING_TYPE_LABELS: Record<MeetingType, string> = {
  LECTURE: 'Lecture',
  LAB: 'Lab',
  PRACTICAL: 'Practical',
  LISTENING: 'Listening',
};

export interface ScheduleResponse {
  scheduleId: string;
  generationId: string;
  teachingAssignmentId: string | null;
  teachingGroupId: string | null;
  courseCode: string;
  courseName: string;
  staffName: string;
  sectionName: string;
  semesterNo: number;
  dayOfWeek: number;
  startSlotId: string;
  startPeriodNo: number;
  startTime: string;
  endSlotId: string;
  endPeriodNo: number;
  endTime: string;
  scheduleStatus: ScheduleStatus;
  scheduleType: ScheduleType;
  meetingType: MeetingType | null;
  sections: string[];
  staffNames: string[];
  // Room allocation. `roomId` is null when the session has no room yet (a draft
  // that has not been room-assigned). See docs/mongodb-schema.md §4.
  roomId: string | null;
  roomNumber: string | null;
  building: Building | null;
  roomType: RoomType | null;
  createdAt: string;
}

export interface GenerationSessionResponse {
  generationId: string;
  termId: string;
  academicYear: string;
  /** ID of the user who initiated the generation.
   * For HOD-led generations this is the staff profile _id (COL.staff).
   * For admin-led generations this is the user account _id (COL.users).
   * These are different ID spaces — never look this up in COL.staff without
   * first checking generatedByRole. Never an empty string. */
  generatedByStaffId: string | null;
  /** Role of the initiator: 'hod' for HOD-led generations, 'admin' for
   * system-admin-led generations. Determines which collection to query for
   * display info: COL.staff for 'hod', COL.users for 'admin'. */
  generatedByRole: 'admin' | 'hod' | null;
  generatedByStaffNo: string;
  status: GenerationStatus;
  /** The exam type that drives this generation's scope (an exam term names
   *  its own exam type; a base term does not). */
  examTypeId?: string | null;
  startedAt: string | null;
  publishedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt?: string | null;
  updatedByStaffId?: string | null;
  updatedByRole?: 'admin' | 'hod' | null;
  updatedByName?: string | null;
  failureReport: string | null;
  /** PHASE_2G118 — read-only dispatch/progress projection for honest UI status. */
  jobId?: string | null;
  jobSequence?: number | null;
  jobState?: string | null;
  queuedAt?: string | null;
  attemptStartedAt?: string | null;
  expectedScheduleCount?: number | null;
  persistedScheduleCount?: number | null;
  persistenceStatus?: string | null;
  lastError?: string | null;
  /** PHASE 29 — canonical structural identity and structured novelty error code. */
  structuralIdentity?: string | null;
  noveltyErrorCode?: string | null;
}

export interface GenerationManageResponse {
  isHod: boolean;
  canManage: boolean;
  generation: GenerationSessionResponse | null;
}

export interface GenerationSnapshotResponse {
  generationId: string;
  snapshotId: string | null;
  termId: string;
  status: 'SNAPSHOT_PREPARING' | 'SNAPSHOT_READY' | 'SNAPSHOT_INVALID' | 'SNAPSHOT_ERROR';
}

export interface GenerationScopeSemester {
  semesterId: string;
  semesterNo: number;
  sections: SectionInfoResponse[];
}

export interface SectionInfoResponse {
  sectionId: string;
  sectionName: string;
}

export interface TimetableLobbyMemberResponse {
  memberId: string;
  staffId: string;
  staffNo: string;
  staffName: string;
  unitName: string;
  invitedAt: string;
  joinedAt: string | null;
  joined: boolean;
}

export interface TimetableLobbyResponse {
  lobbyId: string;
  termId: string;
  academicYear: string;
  leaderStaffId: string;
  leaderStaffNo: string;
  leaderName: string;
  status: LobbyStatus;
  generationId: string | null;
  createdAt: string;
  /** Who initiated the lobby (audit). Null for HOD-led lobbies where the leader is the initiator. */
  initiatedByStaffId: string | null;
  /** 'admin' or 'hod' — distinguishes admin-led from HOD-led generation. */
  initiatedByRole: 'admin' | 'hod';
  members: TimetableLobbyMemberResponse[];
}

export interface TimetableLockResponse {
  generationId: string;
  locked: boolean;
  staffId: string | null;
  staffName: string | null;
  expiresAt: string | null;
  /** True when the calling user holds the lock (server-computed). */
  lockedByMe?: boolean;
}

export function lockIsFree(lock: TimetableLockResponse | null | undefined): boolean {
  return !lock || !lock.locked;
}

export interface SwapScheduleResponse {
  swapped: boolean;
  conflicts: string[];
  schedules: ScheduleResponse[];
}

export interface MeetingRequirementResponse {
  requirementId: string;
  courseId: string;
  courseCode: string;
  meetingType: MeetingType;
  sessionsPerWeek: number;
  periodsPerSession: number;
}

export interface TeachingGroupMemberResponse {
  assignmentId: string;
  staffId: string;
  staffNo: string;
  staffName: string;
  sectionId: string;
  sectionName: string;
  unitId: string;
  unitName: string;
}

export interface TeachingGroupResponse {
  groupId: string;
  termId: string;
  academicYear: string;
  courseId: string;
  courseCode: string;
  courseName: string;
  semesterNo: number;
  groupName: string;
  createdAt: string;
  members: TeachingGroupMemberResponse[];
}

export interface TeachingAssignmentResponse {
  assignmentId: string;
  courseId: string;
  courseCode: string;
  courseName: string;
  staffId: string;
  staffNo: string;
  staffName: string;
  staffEmail: string;
  unitId: string;
  unitName: string;
  sectionId: string;
  sectionName: string;
  termId: string;
  academicYear: string;
  assignmentStatus: AssignmentStatus;
  assignedAt: string;
  assignedByStaffId: string;
}

export interface ExamTypeResponse {
  examTypeId: string;
  examTypeName: string;
}

export interface CourseRecord {
  courseId: string;
  unitId: string;
  unitCode: string;
  courseCode: string;
  courseName: string;
  creditUnit: number | null;
  majorId: string | null;
  majorCode: string;
  semesterId: string;
  semesterNo: number;
  isRequired: boolean;
  displayOrder: number;
}

export interface SemesterSelection {
  semesterId: string;
  sectionIds: string[];
}

export interface GenerateTimetableRequest {
  examTypeId: string;
  semesters: SemesterSelection[];
  /**
   * Only sent after the user has reviewed CMR warnings and explicitly chosen
   * to continue. Never set for DEFINITE_INVALID results.
   */
  acknowledgeWarnings?: boolean;
}

export type CmrValidationSeverity = 'DEFINITE_INVALID' | 'WARNING';

export interface CmrValidationIssue {
  severity: CmrValidationSeverity;
  code: string;
  courseId: string;
  courseCode: string;
  sectionIds: string[];
  meetingTypes: string[];
  requirementIds: string[];
  message: string;
  impact: string;
  suggestion: string;
}

export interface CmrValidationResult {
  status: 'VALID' | 'WARNING' | 'INVALID';
  issues: CmrValidationIssue[];
  summary: {
    errors: number;
    warnings: number;
    units: number;
    courses: number;
    sections: number;
  };
  checkedAt: string;
}

export interface ValidateTimetableCmrRequest {
  examTypeId?: string;
  semesters: SemesterSelection[];
}

export interface MeetingRequirementRequest {
  courseId: string;
  meetingType: MeetingType;
  sessionsPerWeek: number;
  periodsPerSession: number;
}

export interface SwapScheduleRequest {
  scheduleId: string;
  targetDay: number;
  targetPeriod: number;
  force: boolean;
  /** The drop-cell occupant the client offered the swap against (optional hint). */
  targetScheduleId?: string;
  /** Mandatory when force=true; stored in the audit log. */
  forceReason?: string;
  correlationId?: string;
  /** Cell the user dragged from (client precondition; server rejects if row moved). */
  sourceDay?: number;
  sourcePeriod?: number;
  /** Auto-generated per call when omitted; stable per user gesture. */
  idempotencyKey?: string;
}

export interface SwapCellRequest {
  scheduleId: string;
  sourceDay: number;
  sourcePeriod: number;
  targetDay: number;
  targetPeriod: number;
  force: boolean;
  /** The drop-cell occupant the client offered the swap against (optional hint). */
  targetScheduleId?: string;
  /** Mandatory when force=true; stored in the audit log. */
  forceReason?: string;
  correlationId?: string;
  /** Auto-generated per call when omitted; stable per user gesture. */
  idempotencyKey?: string;
}

export interface DragStatusRequest {
  action: 'start' | 'move' | 'end';
  scheduleId: string | null;
  day: number | null;
  period: number | null;
  span?: number | null;
  /** Per-gesture token echoed on the realtime event so the sender can ignore
   * its own drag presence (server `staffId` is the user id, not the staff id). */
  dragId?: string | null;
}

export interface CreateGenerationRequest {
  termId: string;
  generatedByStaffId?: string | null;
}

export interface CreateLobbyRequest {
  termId: string;
}

export interface InviteLobbyMemberRequest {
  staffId: string;
}

function queryString(params: Record<string, string | number | boolean | undefined | null>): string {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

// ---------- Staff ----------

export function getCurrentStaff(): Promise<StaffRecord> {
  return apiFetch('/api/staff/me');
}

/**
 * Like `getCurrentStaff`, but a missing staff profile is a normal result
 * (`null`) rather than a 404. Used by admin surfaces where a pure admin has no
 * staff record and the browser should not log a failed request.
 */
export function getCurrentStaffOptional(): Promise<StaffRecord | null> {
  return apiFetch('/api/staff/me?optional=1');
}

export function getStaff(): Promise<StaffRecord[]> {
  return apiFetch('/api/staff');
}

export function getUnitStaff(unitId: string): Promise<StaffRecord[]> {
  return apiFetch(`/api/organizational-units/${unitId}/staff`);
}

export interface AssignedCourseResponse {
  courseId: string;
  courseCode: string;
  courseName: string;
  semesterId: string;
  semesterNo: number;
  sections: SectionInfoResponse[];
}

export interface LecturerResponse {
  staffId: string;
  staffNo: string;
  staffName: string;
  email: string;
  phoneNo: string | null;
  unitId: string;
  unitName: string;
  positions: string[];
  courseCount: number;
  assignedCourses: AssignedCourseResponse[];
}

export function getLecturers(termId?: string): Promise<LecturerResponse[]> {
  return apiFetch(`/api/staff/lecturers${queryString({ termId })}`);
}

// ---------- Terms / semesters / majors / units / sections ----------

export function getTerms(): Promise<AcademicTermRecord[]> {
  return apiFetch('/api/terms');
}

export function getSemesters(): Promise<SemesterRecord[]> {
  return apiFetch('/api/semesters');
}

export function getMajors(): Promise<MajorRecord[]> {
  return apiFetch('/api/majors');
}

export function getUnitMajors(unitId: string): Promise<MajorRecord[]> {
  return apiFetch(`/api/organizational-units/${unitId}/majors`);
}

export function getOrganizationalUnits(): Promise<OrganizationalUnitRecord[]> {
  return apiFetch('/api/organizational-units');
}

export function getSections(): Promise<SectionRecord[]> {
  return apiFetch('/api/sections');
}

// ---------- Schedules ----------

export function getSchedules(params?: {
  termId?: string;
  sectionId?: string;
  staffId?: string;
  dayOfWeek?: number;
}): Promise<ScheduleResponse[]> {
  return apiFetch(`/api/schedules${queryString(params ?? {})}`);
}

export function getPublishedSchedules(termId: string): Promise<ScheduleResponse[]> {
  return apiFetch(`/api/schedules/published${queryString({ termId })}`);
}

export interface TimeSlotResponse {
  slotId: string;
  periodNo: number;
  startTime: string;
  endTime: string;
  displayOrder: number;
}

export function getTimeSlots(): Promise<TimeSlotResponse[]> {
  return apiFetch('/api/time-slots');
}

/**
 * The persisted university timetable grid (source of truth in the time_slots
 * table): P1=09:00-10:00 … P3=11:00-12:00, Lunch=12:00-13:00,
 * P4=13:00-14:00 … P6=15:00-16:00. The school day runs 09:00-16:00.
 */
export const PERSISTED_PERIOD_LABELS: readonly string[] = [
  '09:00 \u2013 10:00',
  '10:00 \u2013 11:00',
  '11:00 \u2013 12:00',
  '13:00 \u2013 14:00',
  '14:00 \u2013 15:00',
  '15:00 \u2013 16:00',
];
export const PERSISTED_LUNCH_LABEL = '12:00 \u2013 13:00';

export interface TimeGridLabels {
  periodLabels: string[];
  lunchLabel: string;
}

const minutesOf = (hm: string): number | null => {
  const m = /^(\d{1,2}):(\d{2})/.exec(hm);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
};

// The timetable server can hand back a uniform timezone-shifted copy of the
// wall-clock time_slots (same shift as normalizeTimeSlots re-anchors in the
// grid). Roll-call schedule times must be re-anchored identically or the
// "start/end" shown for a class would be hours off.

/** Minutes to subtract from a raw roll-call time to land on real wall-clock. */
async function rollCallClockOffset(): Promise<number> {
  try {
    const slots = await getTimeSlots();
    const sorted = [...slots].sort(
      (a, b) => a.displayOrder - b.displayOrder || a.periodNo - b.periodNo
    );
    const p1 = sorted.find((s) => s.periodNo === 1);
    const p1Start = p1 ? minutesOf(p1.startTime) : null;
    if (p1Start === null) return 0;
    const offset = p1Start - 9 * 60;
    const p6 = sorted.find((s) => s.periodNo === 6);
    const p6End = p6 ? minutesOf(p6.endTime) : null;
    if (p6End !== null && p6End - offset !== 16 * 60) return 0;
    return offset;
  } catch {
    return 0;
  }
}

/** "HH:mm[:ss]" minus deltaMinutes, wrapped to a 24h "HH:mm" wall-clock. */
const shiftTimeOf = (hhmm: string, deltaMinutes: number): string => {
  const parts = hhmm.split(':');
  let total = Number(parts[0]) * 60 + Number(parts[1] ?? 0);
  total = (((total - deltaMinutes) % 1440) + 1440) % 1440;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
};

/**
 * Minutes to subtract from a timetable time the server returned as a
 * timezone-shifted copy, so it lands on the authoritative wall-clock grid
 * (P1 starts 09:00, P6 ends 16:00). Returns 0 when the grid is already real.
 */
export function timeSlotOffsetMinutes(slots: TimeSlotResponse[]): number {
  if (!Array.isArray(slots) || slots.length === 0) return 0;
  const sorted = [...slots].sort((a, b) => a.displayOrder - b.displayOrder || a.periodNo - b.periodNo);
  const p1 = sorted.find((s) => s.periodNo === 1);
  const p1Start = p1 ? minutesOf(p1.startTime) : null;
  if (p1Start === null) return 0;
  const offset = p1Start - 9 * 60;
  const p6 = sorted.find((s) => s.periodNo === 6);
  const p6End = p6 ? minutesOf(p6.endTime) : null;
  if (p6End !== null && p6End - offset !== 16 * 60) return 0;
  return offset;
}

/** Re-anchors a shifted "HH:mm[:ss]" timetable time onto the real wall-clock grid. */
export function reanchorTime(hhmm: string, offsetMin: number): string {
  return offsetMin === 0 ? hhmm : shiftTimeOf(hhmm, offsetMin);
}

const hmOf = (min: number): string =>
  `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

const timeLabelOf = (a: number | null, b: number | null): string | null =>
  a !== null && b !== null ? `${hmOf(a)} \u2013 ${hmOf(b)}` : null;

/**
 * The persisted grid is authoritative: P1 must start at 09:00 and the school
 * day must end at 16:00 (P6 end). The server can return either the exact
 * values or a uniform timezone-shifted copy; either way the labels are
 * re-anchored onto the persisted grid so the timetable always shows the real
 * university hours. A grid that does not re-anchor to 09:00-16:00 falls back
 * to the persisted labels.
 */
export function normalizeTimeSlots(slots: TimeSlotResponse[]): TimeGridLabels {
  const fallback: TimeGridLabels = { periodLabels: [...PERSISTED_PERIOD_LABELS], lunchLabel: PERSISTED_LUNCH_LABEL };
  if (!Array.isArray(slots) || slots.length === 0) return fallback;
  const sorted = [...slots].sort((a, b) => a.displayOrder - b.displayOrder || a.periodNo - b.periodNo);
  const p1 = sorted.find((s) => s.periodNo === 1);
  const p1Start = p1 ? minutesOf(p1.startTime) : null;
  if (p1Start === null) return fallback;
  const offset = p1Start - 9 * 60;
  const p6 = sorted.find((s) => s.periodNo === 6);
  const p6End = p6 ? minutesOf(p6.endTime) : null;
  if (p6End !== null && p6End - offset !== 16 * 60) return fallback;
  const labels: string[] = [];
  for (let p = 1; p <= 6; p++) {
    const slot = sorted.find((s) => s.periodNo === p);
    const start = slot ? minutesOf(slot.startTime) : null;
    const end = slot ? minutesOf(slot.endTime) : null;
    const label = start !== null && end !== null ? timeLabelOf(start - offset, end - offset) : null;
    if (!label) return fallback;
    labels[p - 1] = label;
  }
  const p3 = sorted.find((s) => s.periodNo === 3);
  const p4 = sorted.find((s) => s.periodNo === 4);
  const p3End = p3 ? minutesOf(p3.endTime) : null;
  const p4Start = p4 ? minutesOf(p4.startTime) : null;
  const lunch =
    p3End !== null && p4Start !== null
      ? timeLabelOf(p3End - offset, p4Start - offset)
      : PERSISTED_LUNCH_LABEL;
  return { periodLabels: labels, lunchLabel: lunch ?? PERSISTED_LUNCH_LABEL };
}

/**
 * Fetches the persisted time-slot configuration and normalizes it onto the
 * authoritative 09:00-16:00 grid. Never rejects: falls back to the persisted
 * labels when the server is unreachable.
 */
export function getTimetableTimeGrid(): Promise<TimeGridLabels> {
  return getTimeSlots()
    .then(normalizeTimeSlots)
    .catch(() => ({ periodLabels: [...PERSISTED_PERIOD_LABELS], lunchLabel: PERSISTED_LUNCH_LABEL }));
}

// ---------- Courses ----------

export function getCourses(params?: {
  majorId?: string;
  semesterId?: string;
  unitId?: string;
}): Promise<CourseRecord[]> {
  return apiFetch(`/api/courses${queryString(params ?? {})}`);
}

export interface CourseRequest {
  unitId: string;
  courseCode: string;
  courseName: string;
  creditUnit: number;
  majorId?: string | null;
  semesterId?: string | null;
  isRequired?: boolean;
  displayOrder?: number;
}

export function createCourse(request: CourseRequest): Promise<CourseRecord> {
  return apiFetch('/api/courses', { method: 'POST', body: JSON.stringify(request) });
}

export function updateCourse(courseId: string, request: CourseRequest): Promise<CourseRecord> {
  return apiFetch(`/api/courses/${courseId}`, { method: 'PUT', body: JSON.stringify(request) });
}

export function deleteCourse(courseId: string): Promise<void> {
  return apiFetch(`/api/courses/${courseId}`, { method: 'DELETE' });
}

// ---------- Rooms ----------

export function getRooms(params?: {
  building?: Building;
  roomType?: RoomType;
  isActive?: boolean;
}): Promise<RoomRecord[]> {
  return apiFetch(`/api/rooms${queryString(params ?? {})}`);
}

export interface RoomRequest {
  roomNumber: string;
  roomType: RoomType;
  building: Building;
  capacity: number;
  isActive?: boolean;
}

export function createRoom(request: RoomRequest): Promise<RoomRecord> {
  return apiFetch('/api/rooms', { method: 'POST', body: JSON.stringify(request) });
}

export function updateRoom(roomId: string, request: Partial<RoomRequest>): Promise<RoomRecord> {
  return apiFetch(`/api/rooms/${roomId}`, { method: 'PUT', body: JSON.stringify(request) });
}

export function deleteRoom(roomId: string): Promise<void> {
  return apiFetch(`/api/rooms/${roomId}`, { method: 'DELETE' });
}

// ---------- Section Home Rooms ----------

/**
 * Complete (semester, section) → home CLASS room mapping. Rows without an
 * explicit override are resolved deterministically and marked `source:
 * 'DEFAULT'`; `source: 'MISSING'` means the building has no classroom left.
 */
export function getSectionRooms(): Promise<SectionRoomRecord[]> {
  return apiFetch('/api/section-rooms');
}

export function updateSectionRoom(request: SectionRoomUpdate): Promise<SectionRoomRecord> {
  return apiFetch('/api/section-rooms', { method: 'PUT', body: JSON.stringify(request) });
}

// ---------- Meeting requirements ----------

export function getMeetingRequirements(params?: {
  unitId?: string;
  semesterId?: string;
}): Promise<MeetingRequirementResponse[]> {
  return apiFetch(`/api/meeting-requirements${queryString(params ?? {})}`);
}

export function createMeetingRequirement(
  request: MeetingRequirementRequest,
): Promise<MeetingRequirementResponse> {
  return apiFetch('/api/meeting-requirements', {
    method: 'POST',
    body: JSON.stringify(request),
  });
}

export function updateMeetingRequirement(
  requirementId: string,
  request: MeetingRequirementRequest,
): Promise<MeetingRequirementResponse> {
  return apiFetch(`/api/meeting-requirements/${requirementId}`, {
    method: 'PUT',
    body: JSON.stringify(request),
  });
}

export function deleteMeetingRequirement(requirementId: string): Promise<void> {
  return apiFetch(`/api/meeting-requirements/${requirementId}`, { method: 'DELETE' });
}

// ---------- Teaching groups ----------

export function getTeachingGroups(termId?: string): Promise<TeachingGroupResponse[]> {
  return apiFetch(`/api/teaching-groups${queryString({ termId })}`);
}

export function createTeachingGroup(request: {
  termId: string;
  courseId: string;
  assignmentIds: string[];
}): Promise<TeachingGroupResponse> {
  return apiFetch('/api/teaching-groups', {
    method: 'POST',
    body: JSON.stringify(request),
  });
}

export function deleteTeachingGroup(groupId: string): Promise<void> {
  return apiFetch(`/api/teaching-groups/${groupId}`, { method: 'DELETE' });
}

export function addTeachingGroupMembers(
  groupId: string,
  assignmentIds: string[]
): Promise<TeachingGroupResponse> {
  return apiFetch(`/api/teaching-groups/${groupId}/members`, {
    method: 'POST',
    body: JSON.stringify({ assignmentIds }),
  });
}

export function updateTeachingGroup(
  groupId: string,
  assignmentIds: string[]
): Promise<TeachingGroupResponse> {
  return apiFetch(`/api/teaching-groups/${groupId}`, {
    method: 'PATCH',
    body: JSON.stringify({ assignmentIds }),
  });
}

// ---------- Teaching assignments ----------

export function getTeachingAssignments(params?: {
  termId?: string;
  staffId?: string;
  courseId?: string;
  sectionId?: string;
}): Promise<TeachingAssignmentResponse[]> {
  return apiFetch(`/api/teaching-assignments${queryString(params ?? {})}`);
}

export interface TeachingAssignmentRequest {
  courseId: string;
  staffId: string;
  sectionId: string;
  termId: string;
  assignmentStatus?: AssignmentStatus;
  assignedByStaffId?: string | null;
}

export function createTeachingAssignment(request: TeachingAssignmentRequest): Promise<TeachingAssignmentResponse> {
  return apiFetch('/api/teaching-assignments', { method: 'POST', body: JSON.stringify(request) });
}

export function deleteTeachingAssignment(assignmentId: string): Promise<void> {
  return apiFetch(`/api/teaching-assignments/${assignmentId}`, { method: 'DELETE' });
}

export function updateTeachingAssignment(
  assignmentId: string,
  payload: { staffId?: string; assignmentStatus?: AssignmentStatus },
): Promise<TeachingAssignmentResponse> {
  return apiFetch(`/api/teaching-assignments/${assignmentId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

// ---------- Exam types ----------

export function getExamTypes(): Promise<ExamTypeResponse[]> {
  return apiFetch('/api/exam-types');
}

// ---------- Generations ----------

export function getGenerations(termId?: string): Promise<GenerationSessionResponse[]> {
  return apiFetch(`/api/generations${queryString({ termId })}`);
}

export function getGenerationManage(termId?: string): Promise<GenerationManageResponse> {
  return apiFetch(`/api/generations/manage${queryString({ termId })}`);
}

export function getGenerationScope(termId: string, examTypeId?: string): Promise<GenerationScopeSemester[]> {
  return apiFetch(`/api/generations/scope${queryString({ termId, examTypeId })}`);
}

/** The scope a generation was actually generated with (its frozen scope). */
export function getGenerationScopeForGeneration(
  generationId: string
): Promise<GenerationScopeSemester[]> {
  return apiFetch(`/api/generations/scope${queryString({ generationId })}`);
}

export function getGeneration(generationId: string): Promise<GenerationSessionResponse> {
  return apiFetch(`/api/generations/${generationId}`);
}

export function createGeneration(request: CreateGenerationRequest): Promise<GenerationSessionResponse> {
  return apiFetch('/api/generations', {
    method: 'POST',
    body: JSON.stringify(request),
  });
}

export function generateTimetable(
  generationId: string,
  request?: GenerateTimetableRequest,
): Promise<GenerationSessionResponse> {
  return apiFetch(`/api/generations/${generationId}/generate`, {
    method: 'POST',
    body: request ? JSON.stringify(request) : undefined,
  });
}

/** Authoritative pre-solver CMR validation. Read-only. */
export function validateTimetableCmr(
  generationId: string,
  request: ValidateTimetableCmrRequest,
): Promise<CmrValidationResult> {
  return apiFetch(`/api/generations/${generationId}/validate`, {
    method: 'POST',
    body: JSON.stringify(request),
  });
}

// Prepare (or reuse) the backend snapshot owned by generationId when an HOD
// enters the shared workspace. Uses the long timeout because the first prepare
// loads the term-wide source data from the database (can take tens of seconds).
// POSTs to /snapshot (consolidated GET+POST route; see P37-01 repair).
export function prepareSnapshot(generationId: string): Promise<GenerationSnapshotResponse> {
  return apiFetch(`/api/generations/${generationId}/snapshot`, {
    method: 'POST',
    timeoutMs: GENERATION_TIMEOUT_MS,
  });
}

// Returns the current backend snapshot status for generationId so the frontend
// can recover SNAPSHOT_READY after refresh/reconnect without rebuilding.
export function getGenerationSnapshot(generationId: string): Promise<GenerationSnapshotResponse> {
  return apiFetch(`/api/generations/${generationId}/snapshot`);
}

export function publishGeneration(generationId: string): Promise<GenerationSessionResponse> {
  return apiFetch(`/api/generations/${generationId}/publish`, { method: 'POST' });
}

export function cancelGeneration(generationId: string): Promise<GenerationSessionResponse> {
  return apiFetch(`/api/generations/${generationId}/cancel`, { method: 'POST' });
}

export function getGenerationSchedules(generationId: string): Promise<ScheduleResponse[]> {
  return apiFetch(`/api/generations/${generationId}/schedules`);
}

export function deleteGeneration(generationId: string): Promise<void> {
  return apiFetch(`/api/generations/${generationId}`, { method: 'DELETE' });
}

export function publishDragStatus(generationId: string, request: DragStatusRequest): Promise<void> {
  return apiFetch(`/api/generations/${generationId}/drag`, {
    method: 'POST',
    body: JSON.stringify(request),
  });
}

/** Stable id for a single user gesture; used as the idempotency key. */
const newIdempotencyKey = (): string =>
  typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

export function swapSchedules(generationId: string, request: SwapScheduleRequest): Promise<SwapScheduleResponse> {
  return apiFetch(`/api/generations/${generationId}/swap`, {
    method: 'POST',
    body: JSON.stringify({ idempotencyKey: newIdempotencyKey(), ...request }),
  });
}

export function swapCellSchedules(generationId: string, request: SwapCellRequest): Promise<SwapScheduleResponse> {
  return apiFetch(`/api/generations/${generationId}/swap-cell`, {
    method: 'POST',
    body: JSON.stringify({ idempotencyKey: newIdempotencyKey(), ...request }),
  });
}

export interface CreateScheduleRequest {
  generationId: string;
  teachingAssignmentId?: string | null;
  teachingGroupId?: string | null;
  dayOfWeek: number;
  startSlotId: string;
  endSlotId: string;
  scheduleType: ScheduleType;
  scheduleStatus?: ScheduleStatus | null;
  meetingType?: MeetingType | null;
  /** Room to place the session in (optional — drafts may be room-less). */
  roomId?: string | null;
}

/** Re-create a schedule in a draft generation (used to undo a delete). */
export function createSchedule(request: CreateScheduleRequest): Promise<ScheduleResponse> {
  return apiFetch('/api/schedules', {
    method: 'POST',
    body: JSON.stringify({ idempotencyKey: newIdempotencyKey(), ...request }),
  });
}

/** Permanently remove a schedule from a draft generation. Refused for PUBLISHED drafts. */
export function deleteSchedule(scheduleId: string): Promise<void> {
  return apiFetch(`/api/schedules/${scheduleId}`, {
    method: 'DELETE',
    headers: { 'Idempotency-Key': newIdempotencyKey() },
  });
}

// Broadcasts a lobby-scoped TIMETABLE_EDIT_STARTED so every joined HOD browser
// navigates to the same dedicated edit workspace.
export function notifyEditStarted(generationId: string): Promise<void> {
  return apiFetch(`/api/generations/${generationId}/edit`, { method: 'POST' });
}

// ---------- Single-operator editing lock ----------

export function getTimetableLock(generationId: string): Promise<TimetableLockResponse> {
  return apiFetch(`/api/generations/${generationId}/lock`);
}

export function acquireTimetableLock(generationId: string): Promise<TimetableLockResponse> {
  return apiFetch(`/api/generations/${generationId}/lock`, { method: 'POST' });
}

export function heartbeatTimetableLock(generationId: string): Promise<TimetableLockResponse> {
  return apiFetch(`/api/generations/${generationId}/lock/heartbeat`, { method: 'POST' });
}

export function releaseTimetableLock(generationId: string): Promise<TimetableLockResponse> {
  return apiFetch(`/api/generations/${generationId}/lock/release`, { method: 'POST' });
}

// ---------- Generation lobbies ----------

export function getGenerationLobbies(): Promise<TimetableLobbyResponse[]> {
  return apiFetch('/api/timetable-lobbies');
}

export function getGenerationLobby(lobbyId: string): Promise<TimetableLobbyResponse> {
  return apiFetch(`/api/timetable-lobbies/${lobbyId}`);
}

export function createGenerationLobby(request: CreateLobbyRequest): Promise<TimetableLobbyResponse> {
  return apiFetch('/api/timetable-lobbies', {
    method: 'POST',
    body: JSON.stringify(request),
  });
}

export function joinGenerationLobby(lobbyId: string): Promise<TimetableLobbyResponse> {
  return apiFetch(`/api/timetable-lobbies/${lobbyId}/join`, { method: 'POST' });
}

export function inviteLobbyMember(lobbyId: string, staffId: string): Promise<TimetableLobbyResponse> {
  return apiFetch(`/api/timetable-lobbies/${lobbyId}/invite`, {
    method: 'POST',
    body: JSON.stringify({ staffId }),
  });
}

export function cancelGenerationLobby(lobbyId: string): Promise<TimetableLobbyResponse> {
  return apiFetch(`/api/timetable-lobbies/${lobbyId}/cancel`, { method: 'POST' });
}

export function generateFromLobby(lobbyId: string): Promise<TimetableLobbyResponse> {
  return apiFetch(`/api/timetable-lobbies/${lobbyId}/generate`, { method: 'POST', timeoutMs: GENERATION_TIMEOUT_MS });
}
