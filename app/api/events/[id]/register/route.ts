import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { withId, unauth } from '@/lib/route-helpers';
import { emitToAll } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import type { EventRow, EventRegistration } from '@/lib/types';

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;
  const regs = await collection<EventRegistration>(COL.eventRegistrations).find({ event_id: id }).toArray();
  return NextResponse.json(regs);
}

export async function POST(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;
  const events = collection<EventRow>(COL.events);
  const event = await events.findOne({ _id: id });
  if (!event) return NextResponse.json({ message: 'Event not found' }, { status: 404 });

  const regs = collection<EventRegistration>(COL.eventRegistrations);
  const existing = await regs.findOne({ event_id: id, user_email: identity.email });
  if (existing) return NextResponse.json({ message: 'Already registered' }, { status: 409 });

  if (event.max_attendees) {
    const count = await regs.countDocuments({ event_id: id });
    if (count >= event.max_attendees) {
      return NextResponse.json({ message: 'Event is full' }, { status: 400 });
    }
  }

  const reg = withId<Omit<EventRegistration, '_id' | 'id'>>({
    event_id: id,
    user_email: identity.email,
    user_name: identity.name,
    created_at: Date.now(),
  });
  await regs.insertOne(reg);
  emitToAll(RT.eventRegistered, { event_id: id, action: 'add', registration: reg });
  return NextResponse.json(reg, { status: 201 });
}

export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;
  await collection<EventRegistration>(COL.eventRegistrations).deleteOne({ event_id: id, user_email: identity.email });
  emitToAll(RT.eventRegistered, { event_id: id, action: 'remove', user_email: identity.email });
  return NextResponse.json({ ok: true });
}
