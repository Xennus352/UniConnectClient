// ============================================================================
// components/shared/timetableGrid.ts
//
// Pure timetable grid model shared by the on-screen admin timetable and the
// Excel export.
//
// The weekly grid is described ONCE here: how a course session is split into
// contiguous period blocks, how those blocks map onto the 8 visual columns
// (Day | P1 | P2 | P3 | LUNCH | P4 | P5 | P6) and which cells an LMS /
// Assignment reservation may fill. The admin timetable renders this model and
// the Excel workbook is generated from the very same model, so the exported
// file can never disagree with what the user sees on screen.
//
// Nothing in this file imports a spreadsheet library — it is plain data.
// ============================================================================

import type { ScheduleRecord } from '@/components/shared/api';
import { roomOnlyCaption, sectionsOfRow } from '@/components/shared/timetableRooms';

export const TIMETABLE_DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'] as const;

/** Total persisted periods in a school day (P1..P6, lunch is not a period). */
export const TIMETABLE_TOTAL_PERIODS = 6;

/** Grid columns: 0 = Day, 1..3 = P1..P3, 4 = LUNCH, 5..7 = P4..P6. */
export const TIMETABLE_GRID_COLUMNS = 8;

/** Grid column that is a structural divider — no period may occupy it. */
export const TIMETABLE_LUNCH_COLUMN = 4;

export const TIMETABLE_PERIOD_HEADERS = ['P1', 'P2', 'P3', 'LUNCH', 'P4', 'P5', 'P6'] as const;

/** 0-based grid column for a persisted period number (1..6). */
export const periodGridColumn = (period: number): number => (period <= 3 ? period : period + 1);

/** Persisted participating sections of a schedule row (never fabricated). */
export const sectionsOfSchedule = (s: ScheduleRecord): string[] => sectionsOfRow(s);

const clampPeriod = (n: number): number => {
  const v = Math.trunc(Number(n));
  if (!Number.isFinite(v) || v <= 0) return 1;
  return Math.min(TIMETABLE_TOTAL_PERIODS, v);
};

export interface TimetableCohort {
  semesterNo: number;
  section: string;
  items: ScheduleRecord[];
}

/**
 * Presentation grouping key: semester + section. Schedules from different
 * semesters or sections are never merged into the same visual cell.
 */
export const groupSchedulesByCohort = (schedules: ScheduleRecord[]): TimetableCohort[] => {
  const map = new Map<string, TimetableCohort>();
  for (const s of schedules) {
    const semesterNo = s.semesterNo ?? 0;
    for (const section of sectionsOfSchedule(s)) {
      const key = `${semesterNo}|${section}`;
      let group = map.get(key);
      if (!group) {
        group = { semesterNo, section, items: [] };
        map.set(key, group);
      }
      group.items.push(s);
    }
  }
  return [...map.values()].sort(
    (a, b) => a.semesterNo - b.semesterNo || a.section.localeCompare(b.section)
  );
};

export interface TimetableGridSegment {
  /** First occupied period (1-based, persisted period numbering). */
  from: number;
  /** Last occupied period. */
  to: number;
  /** Every session that occupies this contiguous block. */
  sessions: ScheduleRecord[];
  /** Distinct course codes shown in the cell. */
  courseCodes: string[];
  /** True when the session is a LAB meeting. */
  isLab: boolean;
  /** 'Lecture' | 'Lab' */
  label: 'Lecture' | 'Lab';
  /** Room caption — "Room not assigned" when no room is persisted. */
  roomCaption: string;
  /** True when no room is assigned to the segment. */
  roomMissing: boolean;
  /** Combined membership label ("A+B") or '' when the session is not combined. */
  sectionsLabel: string;
}

export interface TimetableGridDay {
  /** Persisted day of week (1 = Monday .. 5 = Friday). */
  day: number;
  /** Display name of the day. */
  name: string;
  /** Course blocks of the day, ordered by start period. */
  segments: TimetableGridSegment[];
  /** LMS / Assignment reservations that fill an otherwise free period. */
  fillersByPeriod: Map<number, ScheduleRecord[]>;
  /** Periods occupied by a course block. */
  covered: Set<number>;
}

/**
 * Build the weekly grid model for one cohort (semester + section).
 *
 * Rules (identical to the on-screen grid):
 *   • Every course session becomes one block per contiguous period range.
 *   • A course crossing lunch is split into a P1–P3 part and a P4–P6 part so
 *     it can never occupy the LUNCH column.
 *   • LMS / Assignment reservations are single-period rows that only fill
 *     cells no course occupies — an occupied cell always wins.
 */
export const buildGridDays = (items: ScheduleRecord[]): TimetableGridDay[] => {
  const days: TimetableGridDay[] = [];

  for (const day of [1, 2, 3, 4, 5]) {
    const dayRows = items.filter((s) => s.dayOfWeek === day);
    const courseRows = dayRows.filter((s) => s.scheduleType === 'COURSE');
    const fillerRows = dayRows.filter((s) => s.scheduleType !== 'COURSE');

    const raw = new Map<string, { from: number; to: number; sessions: ScheduleRecord[] }>();
    for (const s of courseRows) {
      const start = clampPeriod(s.startPeriodNo);
      const end = Math.max(start, clampPeriod(s.endPeriodNo ?? start));
      const parts: Array<[number, number]> = [];
      if (start <= 3) parts.push([start, Math.min(end, 3)]);
      if (end >= 4) parts.push([Math.max(start, 4), end]);
      for (const [from, to] of parts) {
        const key = `${from}-${to}`;
        const seg = raw.get(key) ?? { from, to, sessions: [] };
        seg.sessions.push(s);
        raw.set(key, seg);
      }
    }

    const covered = new Set<number>();
    const segments: TimetableGridSegment[] = [];
    for (const seg of raw.values()) {
      for (let p = seg.from; p <= seg.to; p += 1) covered.add(p);
      const first = seg.sessions[0];
      const isLab = first.meetingType === 'LAB';
      const courseCodes = [...new Set(seg.sessions.map((s) => s.courseCode).filter(Boolean))];
      // Co-located electives can be taught in different rooms. The merged card
      // must show every room, not just the first one, or the timetable would
      // misstate where the other electives meet.
      const roomNumbers = [
        ...new Set(seg.sessions.map((s) => s.roomNumber).filter((r): r is string => Boolean(r))),
      ];
      const roomCaption =
        roomNumbers.length === 0
          ? 'Room not assigned'
          : roomNumbers.length === 1
            ? roomOnlyCaption(first)
            : `${isLab ? 'Lab Rooms' : 'Section Rooms'}: ${roomNumbers.join(' / ')}`;
      const sections = sectionsOfSchedule(first);
      segments.push({
        from: seg.from,
        to: seg.to,
        sessions: seg.sessions,
        courseCodes,
        isLab,
        label: isLab ? 'Lab' : 'Lecture',
        roomCaption,
        roomMissing: roomNumbers.length === 0,
        sectionsLabel: sections.length > 1 ? sections.join('+') : '',
      });
    }
    segments.sort((a, b) => a.from - b.from || a.to - b.to);

    const fillersByPeriod = new Map<number, ScheduleRecord[]>();
    for (const f of fillerRows) {
      const period = clampPeriod(f.startPeriodNo);
      if (covered.has(period)) continue;
      const arr = fillersByPeriod.get(period) ?? [];
      arr.push(f);
      fillersByPeriod.set(period, arr);
    }

    days.push({
      day,
      name: TIMETABLE_DAY_NAMES[day - 1] ?? `Day ${day}`,
      segments,
      fillersByPeriod,
      covered,
    });
  }

  return days;
};

export interface TimetableCourseSummary {
  code: string;
  name: string;
  /** Lecturer(s) teaching the course in this cohort. */
  staff: string[];
  /** Number of course sessions. */
  sessions: number;
  /** Every room the course meets in (persisted rooms only). */
  rooms: string[];
}

/** Course roster of a cohort — mirrors the on-screen "Course Information" list. */
export const summarizeCourses = (items: ScheduleRecord[]): TimetableCourseSummary[] => {
  const byCode = new Map<string, TimetableCourseSummary & { staffSet: Set<string>; roomSet: Set<string> }>();
  for (const s of items) {
    // LMS / Assignment reservations have no course; they belong on the grid
    // but never in the course list.
    if (s.scheduleType !== 'COURSE' || !s.courseCode) continue;
    const staffNames = s.staffNames?.length ? s.staffNames : s.staffName ? [s.staffName] : [];
    const cur = byCode.get(s.courseCode) ?? {
      code: s.courseCode,
      name: s.courseName ?? s.courseCode,
      staff: [],
      sessions: 0,
      rooms: [],
      staffSet: new Set<string>(),
      roomSet: new Set<string>(),
    };
    for (const n of staffNames) if (n) cur.staffSet.add(n);
    if (s.roomNumber) cur.roomSet.add(s.roomNumber);
    cur.sessions += 1;
    byCode.set(s.courseCode, cur);
  }
  return [...byCode.values()]
    .map(({ staffSet, roomSet, ...rest }) => ({ ...rest, staff: [...staffSet], rooms: [...roomSet] }))
    .sort((a, b) => a.code.localeCompare(b.code));
};
