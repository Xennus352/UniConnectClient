import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, badRequest, forbidden, notFound } from '@/lib/route-helpers';
import { currentStaff } from '@/lib/academic';
import {
  listAttendanceForSession,
  type AttendanceRow,
  type ClassScheduleRow,
  type ClassSessionRow,
} from '@/lib/attendance';

/**
 * Edit one existing attendance row.
 *
 * `PUT /api/attendance/{attendanceId}`
 *
 * Body: `{ attendanceStatus: 'PRESENT' | 'ABSENT', remark?,
 *          attendanceStartSlotId?, attendanceEndSlotId? }`
 *
 * This is the "quick edit" the Roll Call History grid uses to flip a single
 * cell of one session.
 *
 * The dynamic segment is named `id` (not `attendanceId`) because Next.js does
 * not allow two different slug names for the same dynamic path — `/api/
 * attendance/{id}` updates a single attendance row while `/api/attendance/
 * {id}/mark` marks a whole class session.
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role === 'student') return forbidden('Not allowed');

  const { id: attendanceId } = await params;
  if (!attendanceId) return notFound('Attendance record not found');

  const attendance = collection<AttendanceRow>(COL.attendance);
  const existing = await attendance.findOne({ _id: attendanceId });
  if (!existing) return notFound('Attendance record not found');

  // Staff may only edit a row of a class they teach.
  const staff = await currentStaff(identity);
  if (staff) {
    const session = await collection<ClassSessionRow>(COL.classSessions).findOne({ _id: existing.sessionId });
    const schedule = session
      ? await collection<ClassScheduleRow>(COL.classSchedules).findOne({ _id: session.scheduleId })
      : null;
    const staffIds = schedule?.staffIds ?? [];
    if (staffIds.length > 0 && !staffIds.includes(staff._id)) {
      return forbidden('You do not teach this class');
    }
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return badRequest('Invalid JSON body');
  }
  const payload = (body ?? {}) as {
    attendanceStatus?: string;
    remark?: string | null;
    attendanceStartSlotId?: string | null;
    attendanceEndSlotId?: string | null;
  };

  const status = payload.attendanceStatus === 'PRESENT' ? 'PRESENT' : 'ABSENT';
  const startSlotId = status === 'PRESENT' ? payload.attendanceStartSlotId ?? null : null;
  const endSlotId = status === 'PRESENT' ? payload.attendanceEndSlotId ?? null : null;

  await attendance.updateOne(
    { _id: attendanceId },
    {
      $set: {
        attendanceStatus: status,
        remark: payload.remark ?? existing.remark ?? null,
        attendanceStartSlotId: startSlotId,
        attendanceEndSlotId: endSlotId,
        markedAt: new Date().toISOString(),
        markedByStaffId: staff?._id ?? existing.markedByStaffId ?? null,
      },
    }
  );

  const records = await listAttendanceForSession(existing.sessionId);
  const updated = records.find((r) => r.attendanceId === attendanceId);
  if (!updated) return notFound('Attendance record not found');
  return NextResponse.json(updated);
}
