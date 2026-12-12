import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import type { Notification } from '@/lib/types';

export const dynamic = 'force-dynamic';

const RETENTION_MS = 3 * 24 * 60 * 60 * 1000;

/** Drop my notifications older than the retention window (called on app load). */
export async function POST() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const threshold = Date.now() - RETENTION_MS;
  await collection<Notification>(COL.notifications).deleteMany({
    created_at: { $lt: threshold },
    $or: [{ recipient_email: identity.email }, { recipient_email: null, recipient_role: identity.role }],
  });

  return NextResponse.json({ ok: true });
}
