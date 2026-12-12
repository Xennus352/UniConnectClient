import 'server-only';
import { collection, COL } from './mongo';
import { withId } from './route-helpers';
import { emitToRole, emitToUser } from './realtime/emit';
import { RT } from './realtime/events';
import type { SessionIdentity } from './session';
import type { Conversation, ChatMessage, Notification, ParticipantMeta } from './types';

export const GROUP_META_EMAIL = '__GROUP__';

export interface ShareRecipient {
  email: string;
  name: string;
  initials: string;
}

export function isGroupConversation(conv: Pick<Conversation, 'participant_ids' | 'participant_meta'>): boolean {
  const meta = Array.isArray(conv.participant_meta) ? conv.participant_meta : [];
  return (conv.participant_ids?.length ?? 0) > 2 || meta.some((m) => m.email === GROUP_META_EMAIL);
}

export function groupCreatorEmail(conv: Pick<Conversation, 'requested_by' | 'participant_meta'>): string {
  if (conv.requested_by) return conv.requested_by;
  const meta = Array.isArray(conv.participant_meta) ? conv.participant_meta : [];
  const gi = meta.findIndex((m) => m.email === GROUP_META_EMAIL);
  return gi >= 0 ? meta[gi + 1]?.email ?? '' : '';
}

export async function findDirectConversation(a: string, b: string): Promise<Conversation | null> {
  return collection<Conversation>(COL.conversations).findOne({
    participant_ids: { $all: [a, b] },
    $expr: { $eq: [{ $size: '$participant_ids' }, 2] },
  });
}

/**
 * Insert one notification and push it over Socket.IO to its recipients, so
 * every open tab shows the alert instantly (the notifications list, the navbar
 * badge and the toast layer all listen to `notification:new`).
 */
export async function insertNotification(row: Omit<Notification, 'id' | '_id'>): Promise<Notification> {
  const doc = withId(row) as Notification;
  await collection<Notification>(COL.notifications).insertOne(doc);
  if (doc.recipient_email) emitToUser(doc.recipient_email, RT.notificationNew, doc);
  if (doc.recipient_role) emitToRole(doc.recipient_role, RT.notificationNew, doc);
  return doc;
}

export async function notify(rows: Omit<Notification, 'id' | '_id'>[]): Promise<void> {
  if (rows.length === 0) return;
  await collection<Notification>(COL.notifications).insertMany(rows.map((r) => withId(r) as Notification));
  for (const row of rows) {
    if (row.recipient_email) emitToUser(row.recipient_email, RT.notificationNew, row);
    if (row.recipient_role) emitToRole(row.recipient_role, RT.notificationNew, row);
  }
}

/**
 * Fan a post/activity share out to the given recipients: open (or create) a
 * direct conversation per recipient, drop the shared attachment as a message,
 * bump unread counts and send notifications. Returns the conversation ids.
 */
export async function shareToRecipients(opts: {
  identity: SessionIdentity;
  recipients: ShareRecipient[];
  attachment: ChatMessage['attachments'];
  content: string;
  preview: string;
  notificationMessage: string;
  activityId?: string;
}): Promise<string[]> {
  const { identity, recipients, attachment, content, preview, notificationMessage, activityId } = opts;
  const conversations = collection<Conversation>(COL.conversations);
  const messages = collection<ChatMessage>(COL.chatMessages);
  const now = Date.now();
  const convIds: string[] = [];

  for (const r of recipients) {
    const participant_ids = [identity.email, r.email].sort();
    const match = await findDirectConversation(identity.email, r.email);
    const meta: ParticipantMeta[] = [
      { email: identity.email, name: identity.name, initials: identity.initials },
      { email: r.email, name: r.name, initials: r.initials },
    ];

    let convId = match?.id ?? null;
    if (match) {
      if (match.status === 'blocked') continue;
      await conversations.updateOne(
        { _id: match.id },
        {
          $set: {
            status: 'active',
            requested_by: identity.email,
            participant_meta: meta,
            last_message_at: now,
          },
        }
      );
      convId = match.id;
    } else {
      const conv = withId({
        participant_ids,
        status: 'active',
        requested_by: identity.email,
        blocked_by: null,
        participant_meta: meta,
        preview,
        unread_map: {},
        hidden_map: {},
        created_at: now,
        last_message_at: now,
      }) as Conversation;
      await conversations.insertOne(conv);
      convId = conv.id;
    }

    if (!convId) continue;
    convIds.push(convId);

    await messages.insertOne(
      withId({
        conversation_id: convId,
        sender_email: identity.email,
        sender_name: identity.name,
        content: content ?? '',
        attachments: attachment ?? [],
        is_read: false,
        created_at: now,
      }) as ChatMessage
    );

    await conversations.updateOne(
      { _id: convId },
      { $set: { last_message_at: now, preview, unread_map: { [r.email]: 1 } } }
    );
  }

  await notify(
    recipients.map((r) => ({
      recipient_email: r.email,
      recipient_role: null,
      type: 'share',
      message: notificationMessage,
      post_id: null,
      activity_id: activityId ?? null,
      actor_email: identity.email,
      actor_name: identity.name,
      read: false,
      created_at: now,
    }))
  );

  return convIds;
}

export function parseRecipients(body: { recipients?: { email?: string; name?: string; initials?: string }[] } | null, meEmail: string): ShareRecipient[] {
  return (body?.recipients ?? [])
    .map((r) => ({
      email: (r.email ?? '').trim().toLowerCase(),
      name: (r.name ?? '').trim() || (r.email ?? '').split('@')[0],
      initials: (r.initials ?? '').trim() || (r.email ?? '').slice(0, 2).toUpperCase(),
    }))
    .filter((r) => r.email && r.email !== meEmail);
}
