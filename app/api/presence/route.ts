import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';

interface PresenceDoc {
  _id: string;
  email: string;
  name?: string;
  role?: string;
  online: boolean;
  last_seen: number;
  updated_at: number;
}

/**
 * Presence is primarily driven by the Socket.IO connection (server.mjs tracks
 * live sockets per user and broadcasts transitions). These endpoints back the
 * client's `pagehide` beacon — so a tab closing immediately still records a
 * last-seen timestamp even before the socket times out — and let the UI read
 * the stored state for users who are offline.
 */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const body = (await request.json().catch(() => ({}))) as { last_seen?: number; online?: boolean };
  const ts = typeof body.last_seen === 'number' && body.last_seen > 0 ? body.last_seen : Date.now();

  await collection<PresenceDoc>(COL.userPresence).updateOne(
    { _id: identity.email },
    {
      $set: {
        email: identity.email,
        name: identity.name,
        role: identity.role,
        last_seen: ts,
        updated_at: Date.now(),
        ...(typeof body.online === 'boolean' ? { online: body.online } : {}),
      },
      $setOnInsert: { online: typeof body.online === 'boolean' ? body.online : true },
    },
    { upsert: true }
  );

  return NextResponse.json({ ok: true });
}

export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const email = new URL(request.url).searchParams.get('email')?.toLowerCase();
  if (!email) return NextResponse.json({ last_seen: null, online: false });

  const doc = await collection<PresenceDoc>(COL.userPresence).findOne(
    { _id: email },
    { projection: { last_seen: 1, online: 1 } }
  );
  return NextResponse.json({ last_seen: doc?.last_seen ?? null, online: doc?.online ?? false });
}
