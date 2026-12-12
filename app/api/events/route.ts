import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { withId, unauth, isMediaUrl } from '@/lib/route-helpers';
import { emitToAll } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import { notify } from '@/lib/social';
import type { EventRow } from '@/lib/types';

const CATEGORIES = ['Sports', 'Academic', 'Cultural', 'Other'];

export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin' && identity.role !== 'student-affair') {
    return NextResponse.json({ message: 'Only admins and student affairs can create events' }, { status: 403 });
  }

  const body = (await request.json().catch(() => null)) as {
    title?: unknown;
    description?: unknown;
    location?: unknown;
    eventDate?: unknown;
    category?: unknown;
    maxAttendees?: unknown;
    imageUrl?: unknown;
    visibility?: unknown;
  } | null;

  const title = typeof body?.title === 'string' ? body.title.trim().slice(0, 120) : '';
  if (!title) return NextResponse.json({ message: 'Title is required' }, { status: 400 });

  const description = typeof body?.description === 'string' ? body.description.trim().slice(0, 2000) : null;
  const location = typeof body?.location === 'string' ? body.location.trim().slice(0, 120) : null;
  const eventDate = Number(body?.eventDate);
  if (!Number.isFinite(eventDate) || eventDate <= 0) {
    return NextResponse.json({ message: 'Invalid event date' }, { status: 400 });
  }

  const category = typeof body?.category === 'string' && CATEGORIES.includes(body.category) ? body.category : 'Other';
  const maxAttendees = body?.maxAttendees === null || body?.maxAttendees === undefined ? null : Number(body.maxAttendees);
  if (maxAttendees !== null && (!Number.isFinite(maxAttendees) || maxAttendees < 1 || !Number.isInteger(maxAttendees))) {
    return NextResponse.json({ message: 'Invalid max attendees' }, { status: 400 });
  }
  const imageUrl = isMediaUrl(typeof body?.imageUrl === 'string' ? body.imageUrl.trim() : '')
    ? (body?.imageUrl as string).trim().slice(0, 2048)
    : null;
  const visibility = body?.visibility === 'private' ? 'private' : 'public';

  const now = Date.now();
  const event = withId<Omit<EventRow, '_id' | 'id'>>({
    title,
    description,
    location,
    event_date: eventDate,
    category,
    max_attendees: maxAttendees,
    image_url: imageUrl,
    visibility,
    created_by: identity.email,
    created_by_name: identity.name,
    created_at: now,
  });
  await collection<EventRow>(COL.events).insertOne(event);
  emitToAll(RT.eventNew, event);

  await notify([
    {
      recipient_role: visibility === 'private' ? 'admin' : 'student',
      recipient_email: null,
      type: 'event',
      message: `New event: ${title}`,
      post_id: null,
      conversation_id: null,
      activity_id: null,
      actor_email: identity.email,
      actor_name: identity.name,
      read: false,
      created_at: now,
    },
  ]);

  return NextResponse.json({ event }, { status: 201 });
}

export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  // Visibility is derived from the server-side session — never from a query
  // parameter the client controls. Private events are an admin / student-affair
  // audience; everyone else sees public events only.
  const filter: Record<string, unknown> = {};
  if (identity.role !== 'admin' && identity.role !== 'student-affair') {
    filter.visibility = 'public';
  }

  const rows = await collection<EventRow>(COL.events).find(filter).sort({ event_date: 1 }).limit(200).toArray();
  return NextResponse.json(rows);
}
