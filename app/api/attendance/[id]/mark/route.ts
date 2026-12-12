import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, badRequest, forbidden, notFound } from '@/lib/route-helpers';
import { currentStaff } from '@/lib/academic';
import {
  listAttendanceForSession,
  type AttendanceRow,
  type ClassSessionRow,
} from '@/lib/attendance';

interface MarkEntry {
  studentId: string;
  attendanceStatus: 'PRESENT' | 'ABSENT';
  remark?: string;
  attendanceStartSlotId?: string | null;
  attendanceEndSlotId?: string | null;
}

/**
 * Mark attendance for one class session.
 *
 * `POST /api/attendance/{sessionId}/mark`
 *
 * Body: `{ entries: [{ studentId, attendanceStatus, remark?,
 *            attendanceStartSlotId?, attendanceEndSlotId? }] }`
 *
 * One row per student is upserted (the collection carries a unique index on
 * sessionId + studentId), so submitting the whole class twice updates the
 * existing rows instead of duplicating them.
 *
 * The dynamic segment is named `id` (not `sessionId`) because Next.js does not
 * allow two different slug names for the same dynamic path — `/api/attendance/
 * {id}` updates a single attendance row while `/api/attendance/{id}/mark` marks
 * a whole class session.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role === 'student') return forbidden('Not allowed');

  const { id: sessionId } = await params;
  if (!sessionId) return badRequest('sessionId is required');

  const session = await collection<ClassSessionRow>(COL.classSessions).findOne({ _id: sessionId });
  if (!session) return notFound('Class session not found');

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return badRequest('Invalid JSON body');
  }
  const entries = Array.isArray((body as { entries?: unknown })?.entries)
    ? ((body as { entries: MarkEntry[] }).entries ?? [])
    : null;
  if (!entries) return badRequest('entries must be an array');

  const staff = await currentStaff(identity);
  const markedByStaffId = staff?._id ?? null;
  const now = new Date().toISOString();

  const attendance = collection<AttendanceRow>(COL.attendance);
  for (const entry of entries) {
    if (!entry?.studentId) continue;
    const status = entry.attendanceStatus === 'PRESENT' ? 'PRESENT' : 'ABSENT';
    const startSlotId = status === 'PRESENT' ? entry.attendanceStartSlotId ?? null : null;
    const endSlotId = status === 'PRESENT' ? entry.attendanceEndSlotId ?? null : null;
    await attendance.updateOne(
      { sessionId, studentId: entry.studentId },
      {
        $set: {
          sessionId,
          studentId: entry.studentId,
          attendanceStatus: status,
          remark: entry.remark ?? null,
          attendanceStartSlotId: startSlotId,
          attendanceEndSlotId: endSlotId,
          markedAt: now,
          markedByStaffId,
          termId: session.termId ?? null,
        },
        $setOnInsert: { _id: `att-${crypto.randomUUID()}` },
      },
      { upsert: true }
    );
  }

  const records = await listAttendanceForSession(sessionId);
  return NextResponse.json(records);
}
