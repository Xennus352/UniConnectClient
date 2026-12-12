import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import type { EventRegistration } from '@/lib/types';

/** Registrations for several events at once: `?eventIds=a,b,c`. */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const ids = (new URL(request.url).searchParams.get('eventIds') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 200);
  if (ids.length === 0) return NextResponse.json([]);

  const rows = await collection<EventRegistration>(COL.eventRegistrations)
    .find({ event_id: { $in: ids } })
    .toArray();
  return NextResponse.json(rows);
}
