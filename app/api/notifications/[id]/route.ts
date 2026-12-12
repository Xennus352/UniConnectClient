import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { emitToUser } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import type { Notification } from '@/lib/types';

type Ctx = { params: Promise<{ id: string }> };

/** Mark one of my notifications as read. */
export async function PATCH(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;

  const notifications = collection<Notification>(COL.notifications);
  const doc = await notifications.findOne({ _id: id });
  if (!doc) return notFound('Notification not found');

  const isMine =
    doc.recipient_email === identity.email ||
    (doc.recipient_email === null && doc.recipient_role === identity.role);
  if (!isMine) return NextResponse.json({ message: 'Forbidden' }, { status: 403 });

  await notifications.updateOne({ _id: id }, { $set: { read: true } });
  const updated = { ...doc, read: true };
  emitToUser(identity.email, RT.notificationRead, updated);
  return NextResponse.json({ ok: true, notification: updated });
}
