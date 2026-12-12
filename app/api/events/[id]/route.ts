import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, isMediaUrl } from '@/lib/route-helpers';
import { emitToAll } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import type { EventRow } from '@/lib/types';

type Ctx = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin' && identity.role !== 'student-affair') {
    return NextResponse.json({ message: 'Forbidden' }, { status: 403 });
  }
  const { id } = await params;
  const body = (await request.json().catch(() => ({}))) as any;
  const $set: Record<string, unknown> = {};
  if (typeof body.title === 'string') $set.title = body.title.trim().slice(0, 120);
  if (typeof body.description === 'string') $set.description = body.description.trim().slice(0, 2000);
  if (typeof body.location === 'string') $set.location = body.location.trim().slice(0, 120);
  if (typeof body.eventDate === 'number' && Number.isFinite(body.eventDate)) $set.event_date = body.eventDate;
  if (typeof body.category === 'string') $set.category = body.category;
  if (body.maxAttendees === null || (typeof body.maxAttendees === 'number' && body.maxAttendees > 0)) {
    $set.max_attendees = body.maxAttendees;
  }
  if (typeof body.imageUrl === 'string' && isMediaUrl(body.imageUrl.trim())) $set.image_url = body.imageUrl.trim().slice(0, 2048);
  if (body.visibility === 'public' || body.visibility === 'private') $set.visibility = body.visibility;

  const events = collection<EventRow>(COL.events);
  await events.updateOne({ _id: id }, { $set });
  const updated = await events.findOne({ _id: id });
  if (updated) emitToAll(RT.eventUpdated, updated);
  return NextResponse.json({ ok: true });
}

export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin' && identity.role !== 'student-affair') {
    return NextResponse.json({ message: 'Forbidden' }, { status: 403 });
  }
  const { id } = await params;
  await collection<EventRow>(COL.events).deleteOne({ _id: id });
  emitToAll(RT.eventDeleted, { id });
  return NextResponse.json({ ok: true });
}
