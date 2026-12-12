import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import { emitToUser } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import type { Notification } from '@/lib/types';

/** Notifications addressed to me personally, or to my role (email-less). */
function mineFilter(email: string, role: string) {
  return {
    $or: [{ recipient_email: email }, { recipient_email: null, recipient_role: role }],
  };
}

export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const rows = await collection<Notification>(COL.notifications)
    .find(mineFilter(identity.email, identity.role))
    .sort({ created_at: -1 })
    .limit(100)
    .toArray();

  return NextResponse.json(rows);
}

export async function PATCH() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  await collection<Notification>(COL.notifications).updateMany(mineFilter(identity.email, identity.role), {
    $set: { read: true },
  });

  // Other open tabs of the same user drop their unread badges too.
  emitToUser(identity.email, RT.notificationsAllRead, { role: identity.role });
  return NextResponse.json({ ok: true });
}
