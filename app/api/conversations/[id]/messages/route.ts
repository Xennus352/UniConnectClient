import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { withId, parseLimit, unauth, badRequest, forbidden, notFound } from '@/lib/route-helpers';
import { emitToConversation, emitToUsers } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import { insertNotification } from '@/lib/social';
import { isGroupConversation } from '@/lib/social';
import type { Conversation, ChatMessage, ChatAttachment, ParticipantMeta } from '@/lib/types';

type Ctx = { params: Promise<{ id: string }> };

const MAX_ATTACHMENT_SIZE = 20 * 1024 * 1024;

async function loadConversation(id: string): Promise<Conversation | null> {
  return collection<Conversation>(COL.conversations).findOne({ _id: id });
}

function isParticipant(conv: Conversation, email: string): boolean {
  return (conv.participant_ids ?? []).some((e) => e.toLowerCase() === email.toLowerCase());
}

/**
 * Newest `limit` messages, oldest-first (the chat window appends at the bottom
 * and pages backwards with `?before=<oldest loaded created_at>`).
 */
export async function GET(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;

  const conv = await loadConversation(id);
  if (!conv) return notFound('Conversation not found');
  if (!isParticipant(conv, identity.email)) return forbidden('Not a participant');

  const url = new URL(request.url);
  const limit = parseLimit(url.searchParams.get('limit'), 20, 200);
  const before = Number(url.searchParams.get('before'));

  const filter: Record<string, unknown> = { conversation_id: id };
  if (Number.isFinite(before) && before > 0) filter.created_at = { $lt: before };

  const rows = await collection<ChatMessage>(COL.chatMessages)
    .find(filter)
    .sort({ created_at: -1 })
    .limit(limit)
    .toArray();

  return NextResponse.json(rows.reverse());
}

/** Send a message. */
export async function POST(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;

  const { content, attachments, mentions } = (await request.json().catch(() => ({}))) as {
    content?: string;
    attachments?: ChatAttachment[];
    mentions?: string[];
  };
  const text = (content ?? '').trim();
  const atts = Array.isArray(attachments) ? attachments : [];

  if (atts.length > 0) {
    const invalid = atts.some(
      (a) =>
        !a ||
        typeof a.name !== 'string' ||
        typeof a.path !== 'string' ||
        !a.path.startsWith(`${id}/`) ||
        typeof a.size !== 'number' ||
        a.size <= 0 ||
        a.size > MAX_ATTACHMENT_SIZE
    );
    if (invalid) return badRequest('Invalid attachment metadata');
  }
  if (!text && atts.length === 0) return badRequest('Empty message');

  const conv = await loadConversation(id);
  if (!conv) return notFound('Conversation not found');
  if (!isParticipant(conv, identity.email)) return forbidden('Not a participant');
  if (conv.status === 'blocked') return NextResponse.json({ message: 'This conversation is blocked' }, { status: 409 });
  if (conv.status === 'pending') {
    return NextResponse.json({ message: 'Message request not accepted yet' }, { status: 409 });
  }

  const now = Date.now();
  const participantMeta = (conv.participant_meta as ParticipantMeta[] | null) ?? [];
  const nameByEmail = new Map<string, string>();
  for (const p of participantMeta) {
    if (p.email && p.email !== '__GROUP__') nameByEmail.set(p.email.toLowerCase(), p.name || p.email.split('@')[0]);
  }

  // Derive @mentions from the text (names + `@everyone`), matched case-insensitively.
  const derived = new Set<string>();
  const names = [...new Set([...nameByEmail.values(), 'everyone'])].filter(Boolean).sort((a, b) => b.length - a.length);
  if (names.length > 0) {
    const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const pattern = new RegExp(`@(${escaped})(?=\\s|$|[.,!?;:…])`, 'gi');
    for (const match of text.match(pattern) ?? []) {
      const name = match.slice(1).toLowerCase();
      if (name === 'everyone') derived.add('everyone');
      else {
        for (const [email, n] of nameByEmail) {
          if (n.toLowerCase() === name) derived.add(email);
        }
      }
    }
  }
  const mentionSet = new Set<string>(derived);
  for (const m of mentions ?? []) {
    const email = (m ?? '').trim().toLowerCase();
    if (!email) continue;
    if (email === 'everyone') mentionSet.add('everyone');
    else if ((conv.participant_ids ?? []).some((e) => e.toLowerCase() === email)) mentionSet.add(email);
  }
  const finalMentions = [...mentionSet];

  const message = withId({
    conversation_id: id,
    sender_email: identity.email,
    sender_name: identity.name,
    content: text,
    attachments: atts.length > 0 ? atts : undefined,
    mentions: finalMentions.length > 0 ? finalMentions : undefined,
    is_read: false,
    created_at: now,
  }) as ChatMessage;
  await collection<ChatMessage>(COL.chatMessages).insertOne(message);

  const others = (conv.participant_ids ?? []).filter((e) => e !== identity.email);
  const unreadMap = { ...((conv.unread_map ?? {}) as Record<string, number>) };
  for (const e of others) unreadMap[e] = (unreadMap[e] ?? 0) + 1;

  const preview = (text || (atts.length > 0 ? '[Attachment]' : '')).slice(0, 140);
  const convs = collection<Conversation>(COL.conversations);
  await convs.updateOne(
    { _id: id },
    { $set: { last_message_at: now, preview, unread_map: unreadMap } }
  );
  const updated = await loadConversation(id);

  // Realtime: everyone in the conversation (room) and every participant (user
  // room, so their sidebar badge updates even when the chat is closed).
  const payload = { message, conversation: updated };
  emitToConversation(id, RT.messageNew, payload);
  emitToUsers(conv.participant_ids ?? [], RT.messageNew, payload);

  const notifyEmails =
    finalMentions.includes('everyone') ? others : others.filter((e) => finalMentions.includes(e));
  for (const email of notifyEmails) {
    await insertNotification({
      recipient_email: email,
      recipient_role: null,
      type: 'message',
      message: isGroupConversation(conv)
        ? `${identity.name} mentioned you in a group chat`
        : `New message from ${identity.name}`,
      post_id: null,
      conversation_id: id,
      activity_id: null,
      actor_email: identity.email,
      actor_name: identity.name,
      read: false,
      created_at: now,
    });
  }

  return NextResponse.json(message, { status: 201 });
}

/** Mark every incoming message in this conversation as read. */
export async function PATCH(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;

  const conv = await loadConversation(id);
  if (!conv) return notFound('Conversation not found');
  if (!isParticipant(conv, identity.email)) return forbidden('Not a participant');

  const now = Date.now();
  const messages = collection<ChatMessage>(COL.chatMessages);
  const unreadIds = (
    await messages
      .find({ conversation_id: id, sender_email: { $ne: identity.email }, is_read: false })
      .project<{ id: string }>({ id: 1 })
      .toArray()
  ).map((m) => m.id);

  let newlyRead: string[] = [];
  if (unreadIds.length > 0) {
    type MessageReadDoc = {
      _id: string;
      id: string;
      message_id: string;
      conversation_id: string;
      reader_email: string;
      read_at: number;
    };
    const reads = collection<MessageReadDoc>(COL.messageReads);
    const existing = await reads
      .find({ conversation_id: id, reader_email: identity.email, message_id: { $in: unreadIds } })
      .project<{ message_id: string }>({ message_id: 1 })
      .toArray();
    const seen = new Set(existing.map((r) => r.message_id));
    newlyRead = unreadIds.filter((mid) => !seen.has(mid as string));
    if (newlyRead.length > 0) {
      await reads.insertMany(
        newlyRead.map((message_id) =>
          withId({ message_id, conversation_id: id, reader_email: identity.email, read_at: now })
        ),
        { ordered: false }
      );
    }
  }

  if (unreadIds.length > 0) {
    await messages.updateMany(
      { conversation_id: id, sender_email: { $ne: identity.email }, is_read: false },
      { $set: { is_read: true } }
    );
  }

  // Replace the whole unread_map object rather than using dot-notation
  // (`unread_map.<email>`), because email addresses contain `.` (e.g. gmail.com)
  // which MongoDB interprets as a nested subdocument path.
  const prevUnreadMap = (conv.unread_map ?? {}) as Record<string, number>;
  const hadUnreadCount = (prevUnreadMap[identity.email] ?? 0) > 0;
  const nextUnreadMap: Record<string, number> = { ...prevUnreadMap, [identity.email]: 0 };

  await collection<Conversation>(COL.conversations).updateOne(
    { _id: id },
    { $set: { unread_map: nextUnreadMap } }
  );

  if (newlyRead.length > 0 || hadUnreadCount || unreadIds.length > 0) {
    const readPayload = {
      conversation_id: id,
      reader_email: identity.email,
      reader_name: identity.name,
      read_at: now,
      message_ids: newlyRead,
    };
    emitToConversation(id, RT.messageRead, readPayload);
    emitToUsers(conv.participant_ids ?? [], RT.messageRead, readPayload);
    emitToUsers([identity.email], RT.conversationUpdated, { conversation_id: id });
  }

  return NextResponse.json({ ok: true });
}
