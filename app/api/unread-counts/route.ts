import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import type { Conversation, ChatMessage, Notification } from '@/lib/types';

/** Sidebar badges: unread chat messages + unread notifications for me. */
export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const convs = await collection<Conversation>(COL.conversations)
    .find({ participant_ids: identity.email, status: 'active' })
    .project<{ id: string }>({ id: 1 })
    .toArray();
  const ids = convs.map((c) => c.id);

  const messages =
    ids.length > 0
      ? await collection<ChatMessage>(COL.chatMessages).countDocuments({
          conversation_id: { $in: ids },
          sender_email: { $ne: identity.email },
          is_read: false,
        })
      : 0;

  const notifications = await collection<Notification>(COL.notifications).countDocuments({
    read: false,
    $or: [{ recipient_email: identity.email }, { recipient_email: null, recipient_role: identity.role }],
  });

  return NextResponse.json({ messages, notifications });
}
