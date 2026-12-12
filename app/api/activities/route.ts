import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { withId, unauth, parseLimit, isMediaUrl } from '@/lib/route-helpers';
import { emitToAll } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import { notify } from '@/lib/social';
import type { Activity } from '@/lib/types';

const KINDS = ['video', 'photo', 'text'];

export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin' && identity.role !== 'student-affair') {
    return NextResponse.json({ message: 'Only admins and student affairs can post activities' }, { status: 403 });
  }

  const body = (await request.json().catch(() => null)) as {
    kind?: unknown;
    caption?: unknown;
    mediaUrl?: unknown;
  } | null;

  const kind = typeof body?.kind === 'string' && KINDS.includes(body.kind) ? body.kind : 'text';
  const caption = typeof body?.caption === 'string' ? body.caption.trim().slice(0, 500) : '';
  const mediaUrl = isMediaUrl(body?.mediaUrl) ? String(body?.mediaUrl).trim().slice(0, 2048) : null;

  if (kind !== 'text' && !mediaUrl) {
    return NextResponse.json({ message: 'Please attach a video or photo' }, { status: 400 });
  }
  if (kind === 'text' && !caption) {
    return NextResponse.json({ message: 'Write something first' }, { status: 400 });
  }

  const now = Date.now();
  const activity = withId<Omit<Activity, '_id' | 'id'>>({
    author_email: identity.email,
    author_name: identity.name,
    author_initials: identity.initials,
    author_role: identity.role,
    kind: kind as 'video' | 'photo' | 'text',
    caption: caption || null,
    media_url: mediaUrl,
    created_at: now,
    likes_count: 0,
    comments_count: 0,
    shares_count: 0,
  });
  await collection<Activity>(COL.activities).insertOne(activity);
  emitToAll(RT.activityNew, activity);

  await notify([
    {
      recipient_role: 'student',
      recipient_email: null,
      type: 'event',
      message: `New activity: ${caption.slice(0, 80) || 'a new post is live'}`,
      post_id: null,
      conversation_id: null,
      activity_id: activity.id,
      actor_email: identity.email,
      actor_name: identity.name,
      read: false,
      created_at: now,
    },
  ]);

  return NextResponse.json({ activity }, { status: 201 });
}

export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const url = new URL(request.url);
  const limit = parseLimit(url.searchParams.get('limit'), 20, 100);
  const before = Number(url.searchParams.get('before'));
  const author = url.searchParams.get('author');

  const filter: Record<string, unknown> = {};
  if (Number.isFinite(before) && before > 0) filter.created_at = { $lt: before };
  if (author) filter.author_email = author;

  const rows = await collection<Activity>(COL.activities)
    .find(filter)
    .sort({ created_at: -1 })
    .limit(limit)
    .toArray();
  return NextResponse.json(rows);
}
