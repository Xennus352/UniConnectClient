import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';
import { loadSlotTimes, scheduleToDto, type ClassScheduleRow } from '@/lib/timetable';
import type { ScheduleResponse } from '@/components/shared/api';

type Ctx = { params: Promise<{ scheduleId: string }> };

/** ScheduleResponse of one schedule. */
export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { scheduleId } = await params;
  const schedule = await collection<ClassScheduleRow>(COL.classSchedules).findOne({
    _id: scheduleId,
  });
  if (!schedule) return notFound('Class schedule not found');
  return NextResponse.json<ScheduleResponse>(scheduleToDto(schedule, await loadSlotTimes()));
}

/**
 * Permanently remove a schedule from a draft generation. HOD (or admin) only,
 * and refused for a PUBLISHED timetable. Port of `ClassScheduleService.delete`.
 */
export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { scheduleId } = await params;
  const schedules = collection<ClassScheduleRow>(COL.classSchedules);
  const schedule = await schedules.findOne({ _id: scheduleId });
  if (!schedule) return notFound('Class schedule not found');

  const generation = await collection<{ _id: string; status: string }>(COL.generationSessions).findOne(
    { _id: schedule.generationId }
  );
  if (generation?.status === 'PUBLISHED') {
    return NextResponse.json(
      { message: 'Cannot modify schedules of a published timetable' },
      { status: 409 }
    );
  }

  const guard = await requireHodOrAdmin(identity);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  await schedules.deleteOne({ _id: scheduleId });
  return new NextResponse(null, { status: 204 });
}
