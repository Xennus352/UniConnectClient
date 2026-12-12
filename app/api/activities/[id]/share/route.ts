import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { withId, unauth } from '@/lib/route-helpers';
import { emitToAll } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import { shareToRecipients, parseRecipients } from '@/lib/social';
import type { Activity } from '@/lib/types';

type Ctx = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;
  const body = (await request.json().catch(() => ({}))) as {
    content?: string;
    recipients?: { email?: string; name?: string; initials?: string }[];
  } | null;
  const recipients = parseRecipients(body, identity.email);
  if (recipients.length === 0) return NextResponse.json({ message: 'Select at least one recipient' }, { status: 400 });

  const activity = await collection<Activity>(COL.activities).findOne({ _id: id });
  if (!activity) return NextResponse.json({ message: 'Activity not found' }, { status: 404 });

  const content = (body?.content ?? '').trim();
  const preview = activity.caption ? activity.caption.slice(0, 60) : 'Shared an activity';
  const attachment: { kind: 'post'; post: any } = {
    kind: 'post',
    post: {
      id: activity.id,
      content: activity.caption || '',
      author_name: activity.author_name,
      image: activity.media_url && activity.kind !== 'video' ? activity.media_url : null,
      created_at: activity.created_at,
      tags: [],
      activity: true,
    },
  };

  const convIds = await shareToRecipients({
    identity,
    recipients,
    attachment: [attachment as any],
    content,
    preview,
    notificationMessage: `${identity.name} shared an activity with you`,
    activityId: activity.id,
  });

  await collection<Activity>(COL.activities).updateOne({ _id: id }, { $inc: { shares_count: 1 } });
  const updated = await collection<Activity>(COL.activities).findOne({ _id: id });
  emitToAll(RT.activityShared, { activity_id: id, shares_count: updated?.shares_count ?? 1 });
  return NextResponse.json({ shared: true, conversationIds: convIds }, { status: 201 });
}
