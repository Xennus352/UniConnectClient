import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import { emitToAll } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import type { Post, PostComment } from '@/lib/types';

type Ctx = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;
  if (!id) return NextResponse.json({ message: 'Missing comment id' }, { status: 400 });

  const body = (await request.json().catch(() => ({}))) as { content?: string };
  const text = (body.content ?? '').trim();
  if (!text) return NextResponse.json({ message: 'Empty comment' }, { status: 400 });

  const comments = collection<PostComment>(COL.postComments);
  const comment = await comments.findOne({ _id: id });
  if (!comment) return NextResponse.json({ message: 'Comment not found' }, { status: 404 });
  if (comment.author_email !== identity.email && identity.role !== 'admin') {
    return NextResponse.json({ message: 'Forbidden' }, { status: 403 });
  }

  const updated = { ...comment, content: text, updated_at: Date.now() };
  await comments.updateOne({ _id: id }, { $set: { content: text, updated_at: updated.updated_at } });
  emitToAll(RT.commentUpdated, { comment: updated });
  return NextResponse.json({ ok: true, comment: updated });
}

export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;
  if (!id) return NextResponse.json({ message: 'Missing comment id' }, { status: 400 });

  const comments = collection<PostComment>(COL.postComments);
  const comment = await comments.findOne({ _id: id });
  if (!comment) return NextResponse.json({ message: 'Comment not found' }, { status: 404 });
  if (comment.author_email !== identity.email && identity.role !== 'admin') {
    return NextResponse.json({ message: 'Forbidden' }, { status: 403 });
  }

  await comments.deleteOne({ _id: id });
  const posts = collection<Post>(COL.posts);
  await posts.updateOne({ _id: comment.post_id }, { $inc: { comments_count: -1 } });
  await posts.updateOne({ _id: comment.post_id, comments_count: { $lt: 0 } }, { $set: { comments_count: 0 } });
  const post = await posts.findOne({ _id: comment.post_id });
  emitToAll(RT.commentDeleted, { id, post_id: comment.post_id, comments_count: post?.comments_count ?? 0 });
  return NextResponse.json({ ok: true });
}
