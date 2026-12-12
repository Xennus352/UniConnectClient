import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { withId, unauth, parseLimit } from '@/lib/route-helpers';
import { emitToAll } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import { insertNotification } from '@/lib/social';
import type { Post, PostComment } from '@/lib/types';

type Ctx = { params: Promise<{ id: string }> };

/** Comments of a post, oldest first; `?offset=&limit=` page forwards. */
export async function GET(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;

  const url = new URL(request.url);
  const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
  const limit = parseLimit(url.searchParams.get('limit'), 20, 200);

  const rows = await collection<PostComment>(COL.postComments)
    .find({ post_id: id, deleted_at: null })
    .sort({ created_at: 1 })
    .skip(offset)
    .limit(limit)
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

  const posts = collection<Post>(COL.posts);
  const post = await posts.findOne({ _id: id });
  if (!post) return NextResponse.json({ message: 'Post not found' }, { status: 404 });

  const now = Date.now();
  const comment = withId({
    post_id: id,
    author_email: identity.email,
    author_name: identity.name,
    author_initials: identity.initials,
    content: text,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  }) as PostComment;
  await collection<PostComment>(COL.postComments).insertOne(comment);
  await posts.updateOne({ _id: id }, { $inc: { comments_count: 1 } });

  emitToAll(RT.commentNew, { comment });
  emitToAll(RT.postCommented, { post_id: id, comment, comments_count: (post.comments_count ?? 0) + 1 });

  if (post.author_email && post.author_email !== identity.email) {
    await insertNotification({
      recipient_email: post.author_email,
      recipient_role: null,
      type: 'comment',
      message: `${identity.name} commented on your post`,
      post_id: id,
      conversation_id: null,
      activity_id: null,
      actor_email: identity.email,
      actor_name: identity.name,
      read: false,
      created_at: now,
    });
  }

  return NextResponse.json(comment, { status: 201 });
}
