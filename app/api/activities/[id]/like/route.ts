import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { withId, unauth } from '@/lib/route-helpers';
import { emitToAll } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import { insertNotification } from '@/lib/social';
import type { Activity } from '@/lib/types';

type Ctx = { params: Promise<{ id: string }> };

interface ActivityLike {
  _id: string;
  id: string;
  activity_id: string;
  user_email: string;
  created_at: number;
}

/** Like rows for an activity. */
export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;

  const rows = await collection<ActivityLike>(COL.activityLikes)
    .find({ activity_id: id })
    .sort({ created_at: -1 })
    .limit(500)
    .toArray();

  return NextResponse.json({
    likes: rows.length,
    liked: rows.some((l) => l.user_email.toLowerCase() === identity.email.toLowerCase()),
    likers: rows,
  });
}

/** Toggle like. */
export async function POST(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;
  if (!id) return NextResponse.json({ message: 'Missing activity id' }, { status: 400 });

  const acts = collection<Activity>(COL.activities);
  const activity = await acts.findOne({ _id: id });
  if (!activity) return NextResponse.json({ message: 'Activity not found' }, { status: 404 });

  const likes = collection<ActivityLike>(COL.activityLikes);
  const existing = await likes.findOne({ activity_id: id, user_email: identity.email });
  let liked: boolean;
  if (existing) {
    await likes.deleteOne({ _id: existing._id });
    await acts.updateOne({ _id: id }, { $inc: { likes_count: -1 } });
    liked = false;
  } else {
    await likes.insertOne(
      withId({ activity_id: id, user_email: identity.email, created_at: Date.now() }) as ActivityLike
    );
    await acts.updateOne({ _id: id }, { $inc: { likes_count: 1 } });
    liked = true;

    if (activity.author_email && activity.author_email !== identity.email) {
      await insertNotification({
        recipient_email: activity.author_email,
        recipient_role: null,
        type: 'like',
        message: `${identity.name} liked your activity`,
        post_id: null,
        conversation_id: null,
        activity_id: id,
        actor_email: identity.email,
        actor_name: identity.name,
        read: false,
        created_at: Date.now(),
      });
    }
  }

  const updated = await acts.findOne({ _id: id });
  const payload = { activity_id: id, liked, likes_count: updated?.likes_count ?? 0, user_email: identity.email };
  emitToAll(RT.activityLiked, payload);
  return NextResponse.json({ liked, likes_count: payload.likes_count });
}
