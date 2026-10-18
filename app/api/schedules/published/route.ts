import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, badRequest } from '@/lib/route-helpers';
import { loadSlotTimes, scheduleToDto, type ClassScheduleRow } from '@/lib/timetable';
import type { ScheduleResponse } from '@/components/shared/api';

interface GenerationRow {
  _id: string;
}

/**
 * ScheduleResponse[] — the "normal" view: only the schedules of the term's
 * latest PUBLISHED generation. Port of `ClassScheduleService.getPublished`.
 */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const termId = new URL(request.url).searchParams.get('termId');
  if (!termId) return badRequest('termId is required');

  const published = await collection<GenerationRow>(COL.generationSessions).findOne(
    { termId, status: 'PUBLISHED' },
    { sort: { createdAt: -1 } }
  );
  if (!published) return NextResponse.json([]);

  const rows = await collection<ClassScheduleRow>(COL.classSchedules)
    .find({ generationId: published._id, scheduleStatus: { $ne: 'CANCELLED' } })
    .toArray();
  const slots = await loadSlotTimes();
  const out: ScheduleResponse[] = rows
    .map((row) => scheduleToDto(row, slots))
    .sort((a, b) => a.dayOfWeek - b.dayOfWeek || a.startPeriodNo - b.startPeriodNo);
  return NextResponse.json(out);
}
