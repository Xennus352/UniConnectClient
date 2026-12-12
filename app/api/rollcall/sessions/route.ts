import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, badRequest, forbidden, notFound } from '@/lib/route-helpers';
import { currentStaff } from '@/lib/academic';
import { ensureClassSession, type ClassScheduleRow } from '@/lib/attendance';

/**
 * Create (or reuse) the class session of one occurrence.
 *
 * Body: `{ scheduleId, sessionDate? }` → ClassSessionRecord
 *
 * The session is the identity every attendance row hangs on, so it is created
 * exactly once per (schedule, date) and reused afterwards.
 */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role === 'student') return forbidden('Not allowed');

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return badRequest('Invalid JSON body');
  }
  const payload = (body ?? {}) as { scheduleId?: string; sessionDate?: string };
  const scheduleId = payload.scheduleId;
  if (!scheduleId) return badRequest('scheduleId is required');

  // Staff may only open a session for a schedule they teach.
  const staff = await currentStaff(identity);
  if (staff) {
    const schedule = await collection<ClassScheduleRow>(COL.classSchedules).findOne({ _id: scheduleId });
    if (!schedule) return notFound('Schedule not found');
    const staffIds = schedule.staffIds ?? [];
    if (staffIds.length > 0 && !staffIds.includes(staff._id)) {
      return forbidden('You do not teach this class');
    }
  }

  const ensured = await ensureClassSession(scheduleId, payload.sessionDate);
  if (!ensured) return notFound('Schedule not found');

  const schedule = await collection<ClassScheduleRow>(COL.classSchedules).findOne({ _id: scheduleId });
  const sections = schedule?.sections?.length
    ? schedule.sections
    : schedule?.sectionName
      ? [schedule.sectionName]
      : [];

  return NextResponse.json({
    sessionId: ensured.session._id,
    scheduleId: ensured.session.scheduleId,
    courseCode: schedule?.courseCode ?? '',
    sectionName: schedule?.sectionName ?? sections.join(', '),
    sessionDate: ensured.session.sessionDate,
    sessionStatus: ensured.session.sessionStatus ?? 'SCHEDULED',
    startedAt: ensured.session.startedAt ?? null,
    endedAt: ensured.session.endedAt ?? null,
  });
}
