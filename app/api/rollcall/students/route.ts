import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { unauth, badRequest, forbidden } from '@/lib/route-helpers';
import { buildRollCallRoster } from '@/lib/attendance';

/**
 * The class roster of a Roll Call session.
 *
 * `?scheduleId=cs-…&sessionId=css-…` →
 *   { scheduleId, courseId, courseCode, courseName, semesterId, semesterNo,
 *     sectionNames[], scheduledPeriods, slots[], studentCount, students[] }
 *
 * The roster is the union of the schedule's sections (a combined "A+B"
 * delivery calls both classes, deduplicated by student id) and carries the
 * attendance already marked for the session.
 *
 * Staff only: students never read other people's attendance.
 */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role === 'student') return forbidden('Not allowed');

  const url = new URL(request.url);
  const scheduleId = url.searchParams.get('scheduleId');
  if (!scheduleId) return badRequest('scheduleId is required');
  const sessionId = url.searchParams.get('sessionId') ?? undefined;

  const roster = await buildRollCallRoster(scheduleId, sessionId);
  if (!roster) return NextResponse.json({ error: 'Schedule not found' }, { status: 404 });

  return NextResponse.json(roster);
}
