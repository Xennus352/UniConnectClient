import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import { emitToAll } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import type { Activity } from '@/lib/types';

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;
  const activity = await collection<Activity>(COL.activities).findOne({ _id: id });
  if (!activity) return NextResponse.json({ message: 'Activity not found' }, { status: 404 });
  return NextResponse.json(activity);
}

export async function PATCH(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;

  const body = (await request.json().catch(() => ({}))) as { caption?: unknown };
  if (typeof body.caption !== 'string') {
    return NextResponse.json({ message: 'Caption is required' }, { status: 400 });
  }
  const caption = body.caption.trim().slice(0, 500);

  const acts = collection<Activity>(COL.activities);
  const activity = await acts.findOne({ _id: id });
  if (!activity) return NextResponse.json({ message: 'Activity not found' }, { status: 404 });
  if (activity.author_email !== identity.email) {
    return NextResponse.json({ message: 'Forbidden' }, { status: 403 });
  }

  await acts.updateOne({ _id: id }, { $set: { caption } });
  const updated = await acts.findOne({ _id: id });
  if (updated) emitToAll(RT.activityUpdated, updated);
  return NextResponse.json({ ok: true });
}

export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;

  const acts = collection<Activity>(COL.activities);
  const activity = await acts.findOne({ _id: id });
  if (!activity) return NextResponse.json({ message: 'Activity not found' }, { status: 404 });

  if (activity.author_email !== identity.email && identity.role !== 'admin' && identity.role !== 'student-affair') {
    return NextResponse.json({ message: 'Forbidden' }, { status: 403 });
  }

  await acts.deleteOne({ _id: id });
  emitToAll(RT.activityDeleted, { id });
  return NextResponse.json({ ok: true });
}
