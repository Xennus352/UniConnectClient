import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { withId, unauth } from '@/lib/route-helpers';
import { emitToAll } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import { insertNotification } from '@/lib/social';
import type { Activity, ActivityComment } from '@/lib/types';

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;
  const rows = await collection<ActivityComment>(COL.activityComments)
    .find({ activity_id: id })
    .sort({ created_at: 1 })
    .toArray();
  return NextResponse.json(rows);
}

export async function POST(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;
  const { content } = (await request.json().catch(() => ({ content: '' }))) as { content?: string };
  const text = (content ?? '').trim();
  if (!text) return NextResponse.json({ message: 'Empty comment' }, { status: 400 });

  const acts = collection<Activity>(COL.activities);
  const activity = await acts.findOne({ _id: id });
  if (!activity) return NextResponse.json({ message: 'Activity not found' }, { status: 404 });

  const now = Date.now();
  const comment = withId<Omit<ActivityComment, '_id' | 'id'>>({
    activity_id: id,
    author_email: identity.email,
    author_name: identity.name,
    author_initials: identity.initials,
    content: text,
    created_at: now,
    updated_at: now,
  });
  await collection<ActivityComment>(COL.activityComments).insertOne(comment);
  await acts.updateOne({ _id: id }, { $inc: { comments_count: 1 } });
  emitToAll(RT.commentNew, { comment });

  if (activity.author_email && activity.author_email !== identity.email) {
    await insertNotification({
      recipient_email: activity.author_email,
      recipient_role: null,
      type: 'comment',
      message: `${identity.name} commented on your activity`,
      post_id: null,
      conversation_id: null,
      activity_id: id,
      actor_email: identity.email,
      actor_name: identity.name,
      read: false,
      created_at: now,
    });
  }

  return NextResponse.json(comment, { status: 201 });
}
