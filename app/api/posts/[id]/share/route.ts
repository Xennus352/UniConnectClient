import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { withId, unauth } from '@/lib/route-helpers';
import { emitToAll } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import { parseRecipients, shareToRecipients } from '@/lib/social';
import type { Post } from '@/lib/types';

interface PostShare {
  _id: string;
  id: string;
  post_id: string;
  sharer_email: string;
  sharer_name: string;
  recipients: { email: string; name: string; initials: string }[];
  created_at: number;
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;
  if (!id) return NextResponse.json({ message: 'Missing post id' }, { status: 400 });

  const body = (await request.json().catch(() => ({}))) as {
    recipients?: { email?: string; name?: string; initials?: string }[];
  };
  const recipients = parseRecipients(body, identity.email);
  if (recipients.length === 0) return NextResponse.json({ message: 'No recipients provided' }, { status: 400 });

  const post = await collection<Post>(COL.posts).findOne({ _id: id });
  if (!post) return NextResponse.json({ message: 'Post not found' }, { status: 404 });

  const now = Date.now();
  const share = withId({
    post_id: id,
    sharer_email: identity.email,
    sharer_name: identity.name,
    recipients,
    created_at: now,
  }) as PostShare;
  await collection<PostShare>(COL.postShares).insertOne(share);
  await collection<Post>(COL.posts).updateOne({ _id: id }, { $inc: { shares_count: recipients.length } });

  const sharedAttachment = [
    {
      kind: 'post' as const,
      post: {
        id: post.id,
        content: post.content,
        author_name: post.author_name,
        image: post.image ?? null,
        created_at: post.created_at,
        tags: post.tags,
      },
    },
  ];
  const preview = `Shared a post: ${(post.content ?? '').slice(0, 100)}`;

  const conversations = await shareToRecipients({
    identity,
    recipients,
    attachment: sharedAttachment,
    content: post.content ?? '',
    preview,
    notificationMessage: `${identity.name} shared a post with you`,
  });

  const updated = await collection<Post>(COL.posts).findOne({ _id: id });
  emitToAll(RT.postShared, { post_id: id, shares_count: updated?.shares_count ?? recipients.length });

  return NextResponse.json({ ...share, conversations }, { status: 201 });
}
