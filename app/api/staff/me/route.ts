import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { unauth, notFound } from '@/lib/route-helpers';
import { getStaffByEmail, staffToDto } from '@/lib/academic';

/**
 * StaffRecord of the signed-in user. Students (and staff without a profile)
 * get a 404 — the client treats that as "no staff profile".
 *
 * `?optional=1` is for callers where a missing staff profile is a normal,
 * expected state (e.g. a pure admin generating a timetable). Those callers get
 * `200 null` instead of a 404 so the browser console stays clean.
 */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const optional = new URL(request.url).searchParams.get('optional') === '1';
  const staff = await getStaffByEmail(identity.email);
  if (!staff) {
    if (optional) return NextResponse.json(null);
    return notFound('No staff profile found for the current user');
  }
  return NextResponse.json(staffToDto(staff));
}
