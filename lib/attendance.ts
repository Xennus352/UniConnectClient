// ============================================================================
// lib/attendance.ts
//
// Server-side Roll Call helpers.
//
// The Roll Call feature needs three things that used to live behind an
// external backend:
//
//   1. the roster of a class session   (who is in the class)
//   2. the attendance rows of a session (who was there)
//   3. the period slots a session spans (which periods were taught)
//
// All three are derived from the canonical collections:
//   classSchedules → which sections + which slots + which course
//   students       → the class list (semester + section)
//   classSessions  → the dated occurrence
//   attendance     → the marked rows
//   timeSlots      → the wall-clock periods
//
// The roster is the union of the schedule's sections, so a combined delivery
// ("A+B") calls both classes exactly once, deduplicated by student id.
// ============================================================================

import 'server-only';
import { collection, COL } from './mongo';
import type { StudentRow } from './academic';
import {
  loadSlotTimes,
  type ClassScheduleRow,
  type GenerationRow,
} from './timetable';
import {
  readableScheduleClauses,
  scheduleFilterForGeneration,
} from './generation/read-scope';

export type { ClassScheduleRow } from './timetable';

export interface AttendanceRow {
  _id: string;
  sessionId: string;
  studentId: string;
  attendanceStatus: 'PRESENT' | 'ABSENT';
  remark?: string | null;
  markedAt?: string | null;
  markedByStaffId?: string | null;
  attendanceStartSlotId?: string | null;
  attendanceEndSlotId?: string | null;
  termId?: string | null;
}

export interface ClassSessionRow {
  _id: string;
  scheduleId: string;
  sessionDate: string;
  sessionStatus?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  termId?: string | null;
}

export interface TimeSlotRow {
  _id: string;
  periodNo: number;
  startTime: string;
  endTime: string;
  displayOrder?: number;
}

export interface RollCallSlotDto {
  slotId: string;
  periodNo: number;
  startTime: string;
  endTime: string;
}

export interface RollCallStudentDto {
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

export interface RollCallRosterDto {
  scheduleId: string;
  courseId: string | null;
  courseCode: string | null;
  courseName: string | null;
  semesterId: string | null;
  semesterNo: number | null;
  sectionNames: string[];
  scheduledPeriods: number;
  slots: RollCallSlotDto[];
  studentCount: number;
  students: RollCallStudentDto[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The section ids a schedule is delivered to. */
export const scheduleSectionIds = (schedule: ClassScheduleRow): string[] => {
  if (schedule.sectionIds && schedule.sectionIds.length > 0) return [...schedule.sectionIds];
  const names = schedule.sections?.length ? schedule.sections : schedule.sectionName ? [schedule.sectionName] : [];
  return names.map((name) => (name.startsWith('section-') ? name : `section-${name}`));
};

/** The human section names ("A", "CT") a schedule is delivered to. */
export const scheduleSectionNames = (schedule: ClassScheduleRow): string[] => {
  if (schedule.sections && schedule.sections.length > 0) return [...schedule.sections];
  if (schedule.sectionName) return [schedule.sectionName];
  return scheduleSectionIds(schedule).map((id) => id.replace(/^section-/, ''));
};

/**
 * Expand the stored contiguous attendance range into the slot ids it covers.
 * A PRESENT row without a usable range covers the whole session.
 */
export const expandAttendedSlots = (
  row: AttendanceRow,
  slots: RollCallSlotDto[]
): string[] => {
  if (row.attendanceStatus !== 'PRESENT') return [];
  const start = slots.findIndex((s) => s.slotId === row.attendanceStartSlotId);
  if (start < 0) return slots.map((s) => s.slotId);
  const end = slots.findIndex((s) => s.slotId === row.attendanceEndSlotId);
  const last = end >= start ? end : start;
  return slots.slice(start, last + 1).map((s) => s.slotId);
};

// ---------------------------------------------------------------------------
// Roster
// ---------------------------------------------------------------------------

/**
 * Build the roster of a class session.
 *
 * `sessionId` narrows the attendance to one dated occurrence; without it the
 * attendance of every occurrence of the schedule is merged.
 */
export const buildRollCallRoster = async (
  scheduleId: string,
  sessionId?: string
): Promise<RollCallRosterDto | null> => {
  const schedule = await collection<ClassScheduleRow>(COL.classSchedules).findOne({ _id: scheduleId });
  if (!schedule) return null;

  // Sessions of this schedule (one occurrence, or all of them).
  const sessionFilter = sessionId ? { _id: sessionId } : { scheduleId };
  const sessions = await collection<ClassSessionRow>(COL.classSessions)
    .find(sessionFilter)
    .sort({ sessionDate: 1, _id: 1 })
    .toArray();
  const sessionIds = sessions.map((s) => s._id);

  // The class list: the schedule's semester, restricted to its section(s).
  const sectionIds = scheduleSectionIds(schedule);
  const studentFilter: Record<string, unknown> = {};
  if (typeof schedule.semesterNo === 'number') studentFilter.semesterNo = schedule.semesterNo;
  if (sectionIds.length > 0) studentFilter.sectionId = { $in: sectionIds };
  const students = await collection<StudentRow>(COL.students)
    .find(studentFilter)
    .sort({ rollNo: 1, studentName: 1 })
    .toArray();

  // The periods the session spans.
  const allSlots = await collection<TimeSlotRow>(COL.timeSlots)
    .find({})
    .sort({ displayOrder: 1, periodNo: 1 })
    .toArray();
  const startIndex = allSlots.findIndex((s) => s._id === schedule.startSlotId);
  const endIndex = allSlots.findIndex((s) => s._id === schedule.endSlotId);
  const span = startIndex >= 0 && endIndex >= startIndex ? allSlots.slice(startIndex, endIndex + 1) : allSlots;
  const slots: RollCallSlotDto[] = span.map((s) => ({
    slotId: s._id,
    periodNo: s.periodNo,
    startTime: s.startTime,
    endTime: s.endTime,
  }));

  // The marked rows of those sessions.
  const attendance = sessionIds.length
    ? await collection<AttendanceRow>(COL.attendance).find({ sessionId: { $in: sessionIds } }).toArray()
    : [];

  // One row per student: the newest marked row wins.
  const byStudent = new Map<string, AttendanceRow>();
  for (const row of attendance) {
    const previous = byStudent.get(row.studentId);
    if (!previous || (row.markedAt ?? '') >= (previous.markedAt ?? '')) byStudent.set(row.studentId, row);
  }

  const rosterStudents: RollCallStudentDto[] = students.map((student) => {
    const row = byStudent.get(student._id);
    const attendedSlotIds = row ? expandAttendedSlots(row, slots) : [];
    return {
      studentId: student._id,
      rollNo: student.rollNo ?? student._id,
      studentName: student.studentName ?? student._id,
      attendanceId: row?._id ?? null,
      attendanceStatus: row?.attendanceStatus ?? null,
      remark: row?.remark ?? null,
      attendedSlotIds,
      attendedPeriods: attendedSlotIds.length,
    };
  });

  // Students who were marked but are no longer in the section must still show
  // up — otherwise an attendance sheet could silently lose rows.
  const known = new Set(rosterStudents.map((s) => s.studentId));
  const missing = [...byStudent.values()].filter((row) => !known.has(row.studentId));
  if (missing.length > 0) {
    const extraStudents = await collection<StudentRow>(COL.students)
      .find({ _id: { $in: missing.map((m) => m.studentId) } })
      .toArray();
    const byId = new Map(extraStudents.map((s) => [s._id, s]));
    for (const row of missing) {
      const student = byId.get(row.studentId);
      const attendedSlotIds = expandAttendedSlots(row, slots);
      rosterStudents.push({
        studentId: row.studentId,
        rollNo: student?.rollNo ?? row.studentId,
        studentName: student?.studentName ?? row.studentId,
        attendanceId: row._id,
        attendanceStatus: row.attendanceStatus,
        remark: row.remark ?? null,
        attendedSlotIds,
        attendedPeriods: attendedSlotIds.length,
      });
    }
  }

  const semesterId = schedule.semesterId
    ?? (typeof schedule.semesterNo === 'number' ? `semester-${schedule.semesterNo}` : null);

  return {
    scheduleId: schedule._id,
    courseId: schedule.courseId ?? null,
    courseCode: schedule.courseCode ?? null,
    courseName: schedule.courseName ?? null,
    semesterId,
    semesterNo: schedule.semesterNo ?? null,
    sectionNames: scheduleSectionNames(schedule),
    scheduledPeriods: slots.length,
    slots,
    studentCount: rosterStudents.length,
    students: rosterStudents,
  };
};

// ---------------------------------------------------------------------------
// Attendance records (flat DTO for the board)
// ---------------------------------------------------------------------------

export interface AttendanceRecordDto {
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

/** The marked rows of one session, joined with the student details. */
export const listAttendanceForSession = async (sessionId: string): Promise<AttendanceRecordDto[]> => {
  const rows = await collection<AttendanceRow>(COL.attendance).find({ sessionId }).toArray();
  if (rows.length === 0) return [];
  const students = await collection<StudentRow>(COL.students)
    .find({ _id: { $in: [...new Set(rows.map((r) => r.studentId))] } })
    .toArray();
  const byId = new Map(students.map((s) => [s._id, s]));
  return rows.map((row) => ({
    attendanceId: row._id,
    sessionId: row.sessionId,
    studentId: row.studentId,
    rollNo: byId.get(row.studentId)?.rollNo ?? row.studentId,
    studentName: byId.get(row.studentId)?.studentName ?? row.studentId,
    attendanceStatus: row.attendanceStatus,
    remark: row.remark ?? null,
    markedAt: row.markedAt ?? null,
    markedByStaffId: row.markedByStaffId ?? null,
  }));
};

// ---------------------------------------------------------------------------
// Weekdays
// ---------------------------------------------------------------------------

/** The timetable weekday names, indexed by `dayOfWeek` (1 = Monday). */
export const ROLL_CALL_DAY_NAMES = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
] as const;

export const dayNameOf = (dayOfWeek: number): string =>
  ROLL_CALL_DAY_NAMES[dayOfWeek - 1] ?? `Day ${dayOfWeek}`;

/** The calendar day of a session timestamp: "2026-09-01T17:30:00.000Z" → "2026-09-01". */
export const sessionDateOnly = (sessionDate: string): string =>
  (sessionDate ?? '').slice(0, 10);

// ---------------------------------------------------------------------------
// Published schedules
// ---------------------------------------------------------------------------

/** Every generation whose timetable is published (newest first).
 *
 * A re-solve in progress (`GENERATING` + `republishPreviousAttemptId`) keeps
 * its previous attempt live for readers, so it counts as published too.
 */
export const listPublishedGenerations = async (): Promise<GenerationRow[]> =>
  collection<GenerationRow>(COL.generationSessions)
    .find(
      {
        $or: [
          { status: 'PUBLISHED' },
          { status: 'GENERATING', republishPreviousAttemptId: { $type: 'string' } },
        ],
      },
      { sort: { createdAt: -1 } }
    )
    .toArray();

/** The generation whose published timetable is currently live. */
export const resolvePublishedGeneration = async (): Promise<GenerationRow | null> => {
  const published = await listPublishedGenerations();
  if (published.length <= 1) return published[0] ?? null;

  // Roll Call belongs to the REGULAR semester timetable. Exam terms (midterm /
  // final) are published by the same pipeline, but their rows are exam
  // sittings — the students enrolled in a course are not resolved from them,
  // so an exam timetable must never shadow the regular one while both are
  // published.
  const examTerms = await collection<{ _id: string }>(COL.academicTerms)
    .find({ examTypeId: { $type: 'string' } })
    .project<{ _id: string }>({ _id: 1 })
    .toArray();
  const examTermIds = new Set(examTerms.map((term) => term._id));
  return published.find((generation) => !examTermIds.has(generation.termId)) ?? published[0];
};

/** Every live published schedule of the currently published generation. */
export const listPublishedSchedules = async (
  filter: Record<string, unknown> = {}
): Promise<ClassScheduleRow[]> => {
  const published = await resolvePublishedGeneration();
  if (!published) return [];
  return collection<ClassScheduleRow>(COL.classSchedules)
    .find({
      ...scheduleFilterForGeneration(published),
      scheduleStatus: { $ne: 'CANCELLED' },
      ...filter,
    })
    .toArray();
};

/** Every live published schedule of EVERY published generation (all terms).
 *
 * The admin roll-call view spans the published timetables of all academic
 * terms, so it can filter by term and semester. Stale attempt rows of a
 * previous run are excluded (readableScheduleClauses).
 */
export const listAllPublishedSchedules = async (
  filter: Record<string, unknown> = {}
): Promise<ClassScheduleRow[]> => {
  const published = await listPublishedGenerations();
  if (published.length === 0) return [];
  return collection<ClassScheduleRow>(COL.classSchedules)
    .find({
      $or: readableScheduleClauses(published),
      scheduleStatus: { $ne: 'CANCELLED' },
      ...filter,
    })
    .toArray();
};

// ---------------------------------------------------------------------------
// Class sessions
// ---------------------------------------------------------------------------

/** Create (or reuse) the class session of one occurrence of a schedule. */
export const ensureClassSession = async (
  scheduleId: string,
  sessionDate?: string
): Promise<{ session: ClassSessionRow; created: boolean } | null> => {
  const schedule = await collection<ClassScheduleRow>(COL.classSchedules).findOne({ _id: scheduleId });
  if (!schedule) return null;

  // The occurrence date: the given one, else the next date of the schedule's
  // teaching weekday.
  let date = sessionDate?.slice(0, 10);
  if (!date) {
    const today = new Date();
    const target = schedule.dayOfWeek ?? 1;
    const current = today.getUTCDay() === 0 ? 7 : today.getUTCDay();
    const delta = (target - current + 7) % 7;
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
    d.setUTCDate(d.getUTCDate() + delta);
    date = d.toISOString().slice(0, 10);
  }

  const existing = await collection<ClassSessionRow>(COL.classSessions)
    .find({ scheduleId })
    .toArray();
  const match = existing.find((s) => sessionDateOnly(s.sessionDate) === date);
  if (match) return { session: match, created: false };

  const doc: ClassSessionRow = {
    _id: `css-${crypto.randomUUID()}`,
    scheduleId,
    sessionDate: `${date}T00:00:00.000Z`,
    sessionStatus: 'SCHEDULED',
    startedAt: null,
    endedAt: null,
    termId: schedule.termId ?? null,
  };
  await collection<ClassSessionRow>(COL.classSessions).insertOne(doc as never);
  return { session: doc, created: true };
};

/** Delete a class session and every attendance row that belongs to it. */
export const deleteClassSession = async (sessionId: string): Promise<boolean> => {
  const session = await collection<ClassSessionRow>(COL.classSessions).findOne({ _id: sessionId });
  if (!session) return false;
  await collection<AttendanceRow>(COL.attendance).deleteMany({ sessionId });
  await collection<ClassSessionRow>(COL.classSessions).deleteOne({ _id: sessionId });
  return true;
};

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export interface RollCallHistorySlotTime {
  slotId: string;
  startTime: string;
  endTime: string;
}

export interface RollCallHistoryScheduleDto {
  courseId: string | null;
  courseCode: string | null;
  courseName: string | null;
  semesterNo: number | null;
  sectionNames: string[];
  sharedDelivery: boolean;
  slots: RollCallHistorySlotTime[];
}

export interface RollCallHistorySessionDto {
  sessionId: string;
  sessionDate: string;
  dayOfWeek: string;
  startTime: string;
  endTime: string;
  scheduledPeriods: number;
  scheduleId: string;
}

export interface RollCallHistoryCellDto {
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

export interface RollCallHistoryStudentDto {
  studentId: string;
  rollNo: string;
  studentName: string;
  attendance: RollCallHistoryCellDto[];
  totalScheduledPeriods: number;
  totalAttendedPeriods: number;
  attendancePercentage: number;
}

export interface RollCallHistoryDto {
  schedule: RollCallHistoryScheduleDto;
  sessions: RollCallHistorySessionDto[];
  students: RollCallHistoryStudentDto[];
}

/** Does the schedule deliver to the given section name? */
const matchesSection = (schedule: ClassScheduleRow, sectionName: string): boolean => {
  if (!sectionName) return true;
  return scheduleSectionNames(schedule).includes(sectionName);
};

/**
 * The attendance history of one logical cohort (course + semester + section)
 * inside a date range.
 *
 * Every published schedule of that cohort is resolved (a combined "A+B"
 * delivery counts for both sections), so the history shows the real classes
 * the cohort actually had.
 */
export const buildRollCallHistory = async (
  courseCode: string,
  semesterNo: number,
  sectionName: string,
  fromDate: string,
  toDate: string,
  options: { termId?: string | null; allTerms?: boolean } = {}
): Promise<RollCallHistoryDto | null> => {
  // A term scope (admin view) resolves the cohort inside that term's published
  // timetable; `allTerms` spans every published term. Without either, the
  // currently published timetable is used (the lecturer view).
  const termId = options.termId ?? null;
  const published = termId
    ? await listAllPublishedSchedules({ courseCode, termId })
    : options.allTerms
      ? await listAllPublishedSchedules({ courseCode })
      : await listPublishedSchedules({ courseCode });
  const schedules = published
    .filter((s) => (s.semesterNo ?? null) === semesterNo)
    .filter((s) => matchesSection(s, sectionName));
  if (schedules.length === 0) return null;

  const slotTimes = await loadSlotTimes();
  const scheduleById = new Map(schedules.map((s) => [s._id, s]));

  // The period slots of every matching schedule (the union).
  const slotIds = new Set<string>();
  for (const schedule of schedules) {
    for (const slot of await slotsOf(schedule)) slotIds.add(slot.slotId);
  }
  const slots = [...slotIds]
    .map((id) => {
      const times = slotTimes.get(id);
      return { slotId: id, startTime: times?.startTime ?? '', endTime: times?.endTime ?? '', periodNo: times?.periodNo ?? 0 };
    })
    .sort((a, b) => a.periodNo - b.periodNo)
    .map(({ slotId, startTime, endTime }) => ({ slotId, startTime, endTime }));

  // The class list: when a specific sectionName is requested, restrict strictly to that section
  // (even when the course is delivered as a combined A+B+C class); otherwise use the union.
  let sectionIds = [...new Set(schedules.flatMap((s) => scheduleSectionIds(s)))];
  if (sectionName) {
    const matchedSectionIds = new Set<string>();
    for (const s of schedules) {
      const ids = scheduleSectionIds(s);
      const names = scheduleSectionNames(s);
      names.forEach((n, idx) => {
        if (n.trim().toUpperCase() === sectionName.trim().toUpperCase() && ids[idx]) {
          matchedSectionIds.add(ids[idx]);
        }
      });
    }
    if (matchedSectionIds.size > 0) {
      sectionIds = [...matchedSectionIds];
    } else {
      const secDoc = await collection<{ _id: string; sectionName: string }>(COL.sections).findOne({
        sectionName,
      });
      if (secDoc?._id) sectionIds = [secDoc._id];
    }
  }
  const students = await collection<StudentRow>(COL.students)
    .find({ semesterNo, sectionId: { $in: sectionIds } })
    .sort({ rollNo: 1, studentName: 1 })
    .toArray();

  // The sessions of those schedules inside the date range.
  const allSessions = await collection<ClassSessionRow>(COL.classSessions)
    .find({ scheduleId: { $in: schedules.map((s) => s._id) } })
    .toArray();
  const sessions = allSessions
    .filter((s) => {
      const day = sessionDateOnly(s.sessionDate);
      return day >= fromDate && day <= toDate;
    })
    .sort((a, b) => a.sessionDate.localeCompare(b.sessionDate) || a._id.localeCompare(b._id));

  // The attendance rows of those sessions.
  const attendance = sessions.length
    ? await collection<AttendanceRow>(COL.attendance)
        .find({ sessionId: { $in: sessions.map((s) => s._id) } })
        .toArray()
    : [];
  const byStudentSession = new Map<string, AttendanceRow>();
  for (const row of attendance) byStudentSession.set(`${row.sessionId}|${row.studentId}`, row);

  // The staff names of the markers.
  const staffIds = [...new Set(attendance.map((r) => r.markedByStaffId).filter((id): id is string => !!id))];
  const staffRows = staffIds.length
    ? await collection<{ _id: string; staffName: string }>(COL.staff)
        .find({ _id: { $in: staffIds } })
        .toArray()
    : [];
  const staffNames = new Map(staffRows.map((s) => [s._id, s.staffName]));

  const sessionDtos: RollCallHistorySessionDto[] = sessions.map((session) => {
    const schedule = scheduleById.get(session.scheduleId);
    const scheduleSlots = schedule ? slotsOfSync(schedule, slotTimes) : [];
    const start = scheduleSlots[0];
    const end = scheduleSlots[scheduleSlots.length - 1];
    return {
      sessionId: session._id,
      sessionDate: sessionDateOnly(session.sessionDate),
      dayOfWeek: schedule ? dayNameOf(schedule.dayOfWeek ?? 1) : '',
      startTime: start?.startTime ?? '',
      endTime: end?.endTime ?? '',
      scheduledPeriods: scheduleSlots.length,
      scheduleId: session.scheduleId,
    };
  });

  const studentDtos: RollCallHistoryStudentDto[] = students.map((student) => {
    const cells: RollCallHistoryCellDto[] = sessions.map((session) => {
      const schedule = scheduleById.get(session.scheduleId);
      const scheduleSlots = schedule ? slotsOfSync(schedule, slotTimes) : [];
      const row = byStudentSession.get(`${session._id}|${student._id}`);
      const attended = row ? expandAttendedSlots(row, scheduleSlots) : [];
      return {
        attendanceId: row?._id ?? null,
        sessionId: session._id,
        status: row?.attendanceStatus ?? null,
        attendedPeriods: attended.length,
        scheduledPeriods: scheduleSlots.length,
        attendanceStartSlotId: row?.attendanceStartSlotId ?? null,
        attendanceEndSlotId: row?.attendanceEndSlotId ?? null,
        remark: row?.remark ?? null,
        markedByStaffName: row?.markedByStaffId ? staffNames.get(row.markedByStaffId) ?? null : null,
      };
    });
    const totalScheduledPeriods = cells.reduce((sum, c) => sum + c.scheduledPeriods, 0);
    const totalAttendedPeriods = cells.reduce((sum, c) => sum + c.attendedPeriods, 0);
    return {
      studentId: student._id,
      rollNo: student.rollNo ?? student._id,
      studentName: student.studentName ?? student._id,
      attendance: cells,
      totalScheduledPeriods,
      totalAttendedPeriods,
      attendancePercentage:
        totalScheduledPeriods > 0
          ? Math.round((totalAttendedPeriods / totalScheduledPeriods) * 1000) / 10
          : 0,
    };
  });

  const sectionNames = [...new Set(schedules.flatMap((s) => scheduleSectionNames(s)))].sort();

  return {
    schedule: {
      courseId: schedules[0].courseId ?? null,
      courseCode: schedules[0].courseCode ?? courseCode,
      courseName: schedules[0].courseName ?? null,
      semesterNo: schedules[0].semesterNo ?? semesterNo,
      sectionNames,
      sharedDelivery: sectionNames.length > 1,
      slots,
    },
    sessions: sessionDtos,
    students: studentDtos,
  };
};

/** The period slots a schedule spans, resolved from the slot times. */
const slotsOfSync = (
  schedule: ClassScheduleRow,
  slotTimes: Map<string, { periodNo: number; startTime: string; endTime: string }>
): RollCallSlotDto[] => {
  const all = [...slotTimes.entries()]
    .map(([slotId, t]) => ({ slotId, periodNo: t.periodNo, startTime: t.startTime, endTime: t.endTime }))
    .sort((a, b) => a.periodNo - b.periodNo);
  const start = all.findIndex((s) => s.slotId === schedule.startSlotId);
  const end = all.findIndex((s) => s.slotId === schedule.endSlotId);
  if (start < 0) return [];
  return all.slice(start, (end >= start ? end : start) + 1);
};

const slotsOf = async (schedule: ClassScheduleRow): Promise<RollCallSlotDto[]> =>
  slotsOfSync(schedule, await loadSlotTimes());
