import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { withId, unauth, parseLimit, isMediaUrl } from '@/lib/route-helpers';
import { emitToAll } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import { notify } from '@/lib/social';
import { moderateContent, type ModerationType } from '@/utils/moderate';
import type { Post } from '@/lib/types';

const PENDING_STATUSES = ['pending', 'pending_review'];

export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const body = (await request.json().catch(() => null)) as {
    content?: string;
    image?: string | null;
    videoUrl?: string | null;
    videoFrame?: string | null;
    tags?: unknown;
    item_status?: unknown;
    item_location?: unknown;
  } | null;
  const content = (body?.content ?? '').trim();
  if (!body || (!content && !body.image && !body.videoUrl)) {
    return NextResponse.json({ message: 'Write something or add a photo or video first' }, { status: 400 });
  }

  const videoUrl = isMediaUrl(body.videoUrl) ? body.videoUrl.trim().slice(0, 2048) : null;
  if (videoUrl && body.image) {
    return NextResponse.json({ message: 'A post can have either a photo or a video, not both' }, { status: 400 });
  }

  const item_status = body.item_status === 'lost' || body.item_status === 'found' ? body.item_status : null;
  const item_location =
    typeof body.item_location === 'string' && body.item_location.trim()
      ? body.item_location.trim().slice(0, 60)
      : null;

  const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
  if (typeof body.image === 'string' && body.image.startsWith('data:image/')) {
    const payload = body.image.slice(body.image.indexOf(',') + 1);
    if (payload.length > (MAX_IMAGE_BYTES * 4) / 3 + 8) {
      return NextResponse.json({ message: 'Image is too large — please use an image under 2 MB' }, { status: 400 });
    }
  }

  const HASHTAG_TAGS: Record<string, { label: string; color: string; emoji: string }> = {
    lostfound: { label: 'Lost & Found', color: 'badge-warning', emoji: '🔍' },
    announcement: { label: 'Announcement', color: 'badge-info', emoji: '📢' },
    event: { label: 'Event', color: 'badge-success', emoji: '🎉' },
    general: { label: 'General', color: 'badge-ghost', emoji: '💬' },
  };
  const normalizeTag = (s: string) => s.replace(/^#/, '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  const tags = Array.isArray(body.tags) ? ([...body.tags] as { label?: string }[]) : [];
  const tagLabels = new Set(tags.map((t) => normalizeTag(t.label ?? '')));
  for (const match of content.matchAll(/#[\w&]+/gi)) {
    const key = normalizeTag(match[0]);
    const canon = HASHTAG_TAGS[key === 'lostandfound' ? 'lostfound' : key];
    if (canon && !tagLabels.has(normalizeTag(canon.label))) {
      tags.push(canon);
      tagLabels.add(normalizeTag(canon.label));
    }
  }

  const canPostAnnouncement =
    identity.role === 'admin' || identity.role === 'student-affair' || identity.role === 'lecturer';
  const canPostEvent = identity.role === 'admin' || identity.role === 'student-affair';
  for (let i = tags.length - 1; i >= 0; i -= 1) {
    const key = normalizeTag(tags[i].label ?? '');
    if (key === 'announcement' && !canPostAnnouncement) tags.splice(i, 1);
    if (key === 'event' && !canPostEvent) tags.splice(i, 1);
  }

  const hasLostFound = tagLabels.has('lostfound');
  const moderationPolicy: 'auto' | 'review' = hasLostFound ? 'review' : 'auto';

  const now = Date.now();
  const moderationType: ModerationType = videoUrl ? 'video' : body.image ? 'image' : 'text';
  const videoFrame =
    typeof body.videoFrame === 'string' && body.videoFrame.startsWith('data:') ? body.videoFrame : null;

  const moderate = await moderateContent(content, videoUrl ? videoFrame : body.image ?? null, moderationType);
  if (!moderate.safe) {
    return NextResponse.json(
      { message: `Your post was flagged by the AI content filter${moderate.reason ? `: ${moderate.reason}` : ''}` },
      { status: 422 }
    );
  }

  const status = moderationPolicy === 'review' ? 'pending_review' : 'approved';

  const post = withId<Omit<Post, '_id' | 'id'>>({
    author_email: identity.email,
    author_name: identity.name,
    author_initials: identity.initials,
    author_role: identity.role,
    content,
    image: videoUrl ? null : (body.image ?? null),
    video_url: videoUrl,
    tags: tags as Post['tags'],
    status,
    ai_flags: null,
    moderation_note: null,
    created_at: now,
    updated_at: now,
    likes_count: 0,
    comments_count: 0,
    shares_count: 0,
    item_status,
    item_location,
  });
  await collection<Post>(COL.posts).insertOne(post as Post);
  emitToAll(RT.postNew, post);

  if (status === 'pending_review') {
    const base = {
      type: 'moderation',
      message: `New Lost & Found post by ${identity.name} is awaiting moderation`,
      post_id: post.id,
      created_at: now,
      read: false,
      actor_email: identity.email,
      actor_name: identity.name,
      conversation_id: null,
      activity_id: null,
    };
    await notify([
      { ...base, recipient_role: 'admin', recipient_email: null },
      { ...base, recipient_role: 'student-affair', recipient_email: null },
    ]);
  }

  return NextResponse.json({ post, status }, { status: 201 });
}

export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const url = new URL(request.url);
  const status = url.searchParams.get('status');
  const author = url.searchParams.get('author');
  const limit = parseLimit(url.searchParams.get('limit'), 10, 100);
  const before = Number(url.searchParams.get('before'));

  const filter: Record<string, unknown> = {};
  if (status === 'pending') filter.status = { $in: PENDING_STATUSES };
  else if (status) filter.status = status;
  if (author) filter.author_email = author;
  if (Number.isFinite(before) && before > 0) filter.created_at = { $lt: before };

  const rows = await collection<Post>(COL.posts)
    .find(filter, { projection: { image: 0 } })
    .sort({ created_at: -1 })
    .limit(limit)
    .toArray();
  return NextResponse.json(rows);
}
