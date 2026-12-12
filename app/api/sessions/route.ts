import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';

export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin') {
    return NextResponse.json({ error: 'Admin only' }, { status: 403 });
  }
  const sessions = await collection<{ _id: string; scheduleId: string; sessionDate: string; sessionStatus: string; startedAt?: string | null; endedAt?: string | null }>(COL.classSessions).find({}).sort({ sessionDate: 1, _id: 1 }).toArray();
  if (sessions.length === 0) return NextResponse.json([]);
  const scheduleIds = [...new Set(sessions.map((s) => s.scheduleId))];
  const schedules = await collection<{ _id: string; courseCode?: string | null; sectionName?: string | null; sections?: string[] | null }>(COL.classSchedules).find({ _id: { $in: scheduleIds } }).toArray();
  const bySchedule = new Map(schedules.map((sch) => [sch._id, sch]));
  return NextResponse.json(sessions.map((s) => {
    const sch = bySchedule.get(s.scheduleId);
    return {
      sessionId: s._id,
      scheduleId: s.scheduleId,
      courseCode: sch?.courseCode ?? '',
      sectionName: sch?.sectionName ?? sch?.sections?.[0] ?? '',
      sessionDate: s.sessionDate,
      sessionStatus: s.sessionStatus,
      startedAt: s.startedAt ?? null,
      endedAt: s.endedAt ?? null,
    };
  }));
}
