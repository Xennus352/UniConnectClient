import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { withId, unauth } from '@/lib/route-helpers';
import { emitToAll } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import { insertNotification } from '@/lib/social';
import type { Post } from '@/lib/types';

type Ctx = { params: Promise<{ id: string }> };

interface PostLike {
  _id: string;
  id: string;
  post_id: string;
  user_email: string;
  created_at: number;
}

/** Like rows for a post (feed / likers modal), newest first. */
export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;

  const likers = await collection<PostLike>(COL.postLikes)
    .find({ post_id: id })
    .sort({ created_at: -1 })
    .limit(500)
    .toArray();

  return NextResponse.json({
    likes: likers.length,
    liked: likers.some((l) => l.user_email.toLowerCase() === identity.email.toLowerCase()),
    likers,
  });
}

/** Toggle like. */
export async function POST(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;
  if (!id) return NextResponse.json({ message: 'Missing post id' }, { status: 400 });

  const posts = collection<Post>(COL.posts);
  const post = await posts.findOne({ _id: id });
  if (!post) return NextResponse.json({ message: 'Post not found' }, { status: 404 });

  const likes = collection<PostLike>(COL.postLikes);
  const existing = await likes.findOne({ post_id: id, user_email: identity.email });

  let liked: boolean;
  if (existing) {
    await likes.deleteOne({ _id: existing._id });
    await posts.updateOne({ _id: id }, { $inc: { likes_count: -1 } });
    await posts.updateOne({ _id: id, likes_count: { $lt: 0 } }, { $set: { likes_count: 0 } });
    liked = false;
  } else {
    await likes.insertOne(withId({ post_id: id, user_email: identity.email, created_at: Date.now() }) as PostLike);
    await posts.updateOne({ _id: id }, { $inc: { likes_count: 1 } });
    liked = true;

    if (post.author_email && post.author_email !== identity.email) {
      await insertNotification({
        recipient_email: post.author_email,
        recipient_role: null,
        type: 'like',
        message: `${identity.name} liked your post`,
        post_id: id,
        conversation_id: null,
        activity_id: null,
        actor_email: identity.email,
        actor_name: identity.name,
        read: false,
        created_at: Date.now(),
      });
    }
  }

  const updated = await posts.findOne({ _id: id });
  const payload = {
    post_id: id,
    liked,
    likes_count: updated?.likes_count ?? 0,
    user_email: identity.email,
  };
  emitToAll(RT.postLiked, payload);
  return NextResponse.json({ liked, likes_count: payload.likes_count });
}
