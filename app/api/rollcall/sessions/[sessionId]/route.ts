import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, forbidden, notFound } from '@/lib/route-helpers';
import { currentStaff } from '@/lib/academic';
import { deleteClassSession, type ClassScheduleRow, type ClassSessionRow } from '@/lib/attendance';

/**
 * Delete a class session and every attendance row that belongs to it.
 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role === 'student') return forbidden('Not allowed');

  const { sessionId } = await params;
  if (!sessionId) return notFound('Class session not found');

  const session = await collection<ClassSessionRow>(COL.classSessions).findOne({ _id: sessionId });
  if (!session) return notFound('Class session not found');

  // Staff may only delete a session of a class they teach.
  const staff = await currentStaff(identity);
  if (staff) {
    const schedule = await collection<ClassScheduleRow>(COL.classSchedules).findOne({ _id: session.scheduleId });
    const staffIds = schedule?.staffIds ?? [];
    if (staffIds.length > 0 && !staffIds.includes(staff._id)) {
      return forbidden('You do not teach this class');
    }
  }

  const deleted = await deleteClassSession(sessionId);
  if (!deleted) return notFound('Class session not found');
  return NextResponse.json({ ok: true, sessionId });
}
