import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, badRequest, forbidden } from '@/lib/route-helpers';
import { listAttendanceForSession, type ClassSessionRow } from '@/lib/attendance';

/**
 * The marked attendance rows of a class session.
 *
 * `?sessionId=css-…` → AttendanceRecord[]
 *
 * Staff only: students never read other people's attendance.
 */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role === 'student') return forbidden('Not allowed');

  const url = new URL(request.url);
  const sessionId = url.searchParams.get('sessionId');
  if (!sessionId) return badRequest('sessionId is required');

  const session = await collection<ClassSessionRow>(COL.classSessions).findOne({ _id: sessionId });
  if (!session) return NextResponse.json([]);

  const records = await listAttendanceForSession(sessionId);
  return NextResponse.json(records);
}
