import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, forbidden } from '@/lib/route-helpers';
import { currentStaff } from '@/lib/academic';
import { loadSlotTimes } from '@/lib/timetable';
import {
  dayNameOf,
  listAllPublishedSchedules,
  listPublishedSchedules,
  scheduleSectionNames,
  sessionDateOnly,
  type ClassSessionRow,
} from '@/lib/attendance';

/**
 * The published timetable of the signed-in staff member.
 *
 * `?scope=all` (admins only) returns EVERY published schedule of EVERY
 * published term instead — this is what lets an admin take roll call for all
 * courses of all majors and filter them by term and semester.
 *
 * RollCallSchedule[] — one entry per published schedule, with today's class
 * session (if there is one) resolved. `majorCode` is joined from `courses` so
 * the admin UI can filter by major, `termId` comes from the schedule so the
 * admin UI can filter by academic term.
 */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role === 'student') return forbidden('Not allowed');

  const url = new URL(request.url);
  const scopeAll = url.searchParams.get('scope') === 'all';
  if (scopeAll && identity.role !== 'admin') {
    return forbidden('Only administrators can roll call every course');
  }

  const staff = scopeAll ? null : await currentStaff(identity);
  if (!scopeAll && !staff) return NextResponse.json([]);

  const schedules = scopeAll
    ? await listAllPublishedSchedules({ scheduleType: 'COURSE' })
    : await listPublishedSchedules({ staffIds: staff!._id });
  if (schedules.length === 0) return NextResponse.json([]);

  const courseCodes = [
    ...new Set(schedules.map((s) => s.courseCode).filter((c): c is string => !!c)),
  ];

  const [slotTimes, sessions, courses] = await Promise.all([
    loadSlotTimes(),
    collection<ClassSessionRow>(COL.classSessions)
      .find({ scheduleId: { $in: schedules.map((s) => s._id) } })
      .toArray(),
    courseCodes.length > 0
      ? collection<{ courseCode: string; majorCode?: string | null }>(COL.courses)
          .find({ courseCode: { $in: courseCodes } })
          .project<{ courseCode: string; majorCode?: string | null }>({
            courseCode: 1,
            majorCode: 1,
          })
          .toArray()
      : Promise.resolve([]),
  ]);

  const majorByCourse = new Map(courses.map((c) => [c.courseCode, c.majorCode ?? null]));

  const today = new Date().toISOString().slice(0, 10);

  const out = schedules
    .map((schedule) => {
      const start = slotTimes.get(schedule.startSlotId);
      const end = slotTimes.get(schedule.endSlotId);
      const sectionNames = scheduleSectionNames(schedule);
      const startPeriod = schedule.startPeriodNo ?? start?.periodNo ?? 0;
      const endPeriod = schedule.endPeriodNo ?? end?.periodNo ?? startPeriod;
      const own = sessions.filter((s) => s.scheduleId === schedule._id);
      const todaySession = own.find((s) => sessionDateOnly(s.sessionDate) === today) ?? null;
      return {
        scheduleId: schedule._id,
        dayOfWeek: schedule.dayOfWeek ?? 1,
        dayName: dayNameOf(schedule.dayOfWeek ?? 1),
        startTime: start?.startTime ?? '',
        endTime: end?.endTime ?? '',
        periodCount: Math.max(1, endPeriod - startPeriod + 1),
        courseCode: schedule.courseCode ?? '',
        courseName: schedule.courseName ?? '',
        semesterNo: schedule.semesterNo ?? null,
        termId: schedule.termId ?? null,
        sectionNames,
        sharedDelivery: sectionNames.length > 1,
        majorCode: schedule.courseCode ? majorByCourse.get(schedule.courseCode) ?? null : null,
        todaySessionId: todaySession?._id ?? null,
        todaySessionCompleted: todaySession ? todaySession.sessionStatus === 'COMPLETED' : false,
      };
    })
    .sort((a, b) => a.dayOfWeek - b.dayOfWeek || a.startTime.localeCompare(b.startTime));

  // The attendance rows of today's sessions decide whether the class is done.
  const todaySessionIds = out.map((s) => s.todaySessionId).filter((id): id is string => !!id);
  if (todaySessionIds.length > 0) {
    const marked = await collection(COL.attendance)
      .find({ sessionId: { $in: todaySessionIds } })
      .project<{ sessionId: string }>({ sessionId: 1 })
      .toArray();
    const markedSessions = new Set(marked.map((m) => m.sessionId));
    for (const item of out) {
      if (item.todaySessionId && markedSessions.has(item.todaySessionId)) {
        item.todaySessionCompleted = true;
      }
    }
  }

  return NextResponse.json(out);
}
