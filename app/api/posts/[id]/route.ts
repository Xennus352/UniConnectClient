import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import { emitToAll } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import { insertNotification, notify } from '@/lib/social';
import type { Post } from '@/lib/types';

const ALL_ROLES = ['student', 'lecturer', 'student-affair', 'admin'] as const;

type Ctx = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;

  const fields = (new URL(request.url).searchParams.get('fields') ?? '')
    .split(',')
    .map((f) => f.trim())
    .filter(Boolean);

  const projection = fields.length > 0 ? Object.fromEntries(fields.map((f) => [f, 1])) : undefined;
  const post = await collection<Post>(COL.posts).findOne({ _id: id }, projection ? { projection } : {});
  if (!post) return NextResponse.json({ message: 'Post not found' }, { status: 404 });
  return NextResponse.json(post);
}

export async function PATCH(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;
  if (!id) return NextResponse.json({ message: 'Missing post id' }, { status: 400 });

  const body = (await request.json().catch(() => ({}))) as {
    content?: string;
    status?: string;
    moderationNote?: string;
    item_status?: 'lost' | 'found';
  };
  const posts = collection<Post>(COL.posts);
  const post = await posts.findOne({ _id: id });
  if (!post) return NextResponse.json({ message: 'Post not found' }, { status: 404 });

  const patch: Record<string, unknown> = {};
  let notifyFoundAll = false;

  if (body.content !== undefined) {
    const text = String(body.content).trim();
    if (!text) return NextResponse.json({ message: 'Empty content' }, { status: 400 });
    if (post.author_email !== identity.email) return NextResponse.json({ message: 'Forbidden' }, { status: 403 });
    if (post.content === text) return NextResponse.json({ ok: true, unchanged: true });
    patch.content = text;
    patch.updated_at = Date.now();
  }

  if (body.item_status === 'lost' || body.item_status === 'found') {
    const canToggleStatus =
      post.author_email?.toLowerCase() === identity.email.toLowerCase() ||
      identity.role === 'admin' ||
      identity.role === 'student-affair';
    if (!canToggleStatus) {
      return NextResponse.json({ message: 'Only the post owner can update Lost & Found status' }, { status: 403 });
    }
    if (post.item_status !== body.item_status) {
      patch.item_status = body.item_status;
      patch.updated_at = Date.now();
      if (body.item_status === 'found') {
        notifyFoundAll = true;
      }
    }
  }

  if (body.status !== undefined || body.moderationNote !== undefined) {
    if (identity.role !== 'admin' && identity.role !== 'student-affair')
      return NextResponse.json({ message: 'Forbidden' }, { status: 403 });
    if (body.status !== undefined) patch.status = body.status;
    if (body.moderationNote !== undefined) patch.moderation_note = body.moderationNote;
  }

  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ message: 'Nothing to update' }, { status: 400 });
  }

  await posts.updateOne({ _id: id }, { $set: patch });
  const updated = await posts.findOne({ _id: id });
  if (updated) emitToAll(RT.postUpdated, updated);

  if (notifyFoundAll) {
    const plainSnippet = String(post.content ?? '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    const now = Date.now();
    await notify(
      ALL_ROLES.map((role) => ({
        recipient_email: null,
        recipient_role: role,
        type: 'lost_found_resolved',
        message: `🎉 Lost & Found Update: ${identity.name} marked their item as Found${plainSnippet ? ` — "${plainSnippet}${plainSnippet.length >= 80 ? '…' : ''}"` : ''}`,
        post_id: id,
        conversation_id: null,
        activity_id: null,
        actor_email: identity.email,
        actor_name: identity.name,
        read: false,
        created_at: now,
      }))
    );
  }

  if (post.author_email && body.status !== undefined) {
    await insertNotification({
      recipient_email: post.author_email,
      recipient_role: null,
      type: 'moderation',
      message:
        body.status === 'approved'
          ? 'Your post was approved and published'
          : `Your post was rejected${body.moderationNote ? `: ${body.moderationNote}` : ''}`,
      post_id: id,
      conversation_id: null,
      activity_id: null,
      actor_email: identity.email,
      actor_name: identity.name,
      read: false,
      created_at: Date.now(),
    });
  }

  return NextResponse.json({ ok: true });
}

export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;
  if (!id) return NextResponse.json({ message: 'Missing post id' }, { status: 400 });

  const posts = collection<Post>(COL.posts);
  const post = await posts.findOne({ _id: id });
  if (!post) return NextResponse.json({ message: 'Post not found' }, { status: 404 });

  if (post.author_email !== identity.email && identity.role !== 'admin' && identity.role !== 'student-affair') {
    return NextResponse.json({ message: 'Forbidden' }, { status: 403 });
  }

  await posts.deleteOne({ _id: id });
  emitToAll(RT.postDeleted, { id });
  return NextResponse.json({ ok: true });
}
