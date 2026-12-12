import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, badRequest, forbidden, notFound } from '@/lib/route-helpers';
import { emitToConversation, emitToUsers } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import type { Conversation, ChatMessage } from '@/lib/types';

type Ctx = { params: Promise<{ id: string; messageId: string }> };

async function loadMessage(id: string, messageId: string): Promise<ChatMessage | null> {
  return collection<ChatMessage>(COL.chatMessages).findOne({ _id: messageId, conversation_id: id });
}

async function participantsOf(id: string): Promise<string[]> {
  const conv = await collection<Conversation>(COL.conversations).findOne({ _id: id });
  return conv?.participant_ids ?? [];
}

function broadcast(id: string, event: string, payload: unknown, participants: string[]): void {
  emitToConversation(id, event, payload);
  emitToUsers(participants, event, payload);
}

/** Edit your own message. */
export async function PATCH(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id, messageId } = await params;

  const { content } = (await request.json().catch(() => ({}))) as { content?: string };
  const text = (content ?? '').trim();
  if (!text) return badRequest('Empty message');

  const msg = await loadMessage(id, messageId);
  if (!msg) return notFound('Message not found');
  if (msg.sender_email !== identity.email) return forbidden('Only the sender can edit this message');
  if (msg.is_deleted) return NextResponse.json({ message: 'This message was deleted' }, { status: 409 });

  const editedAt = Date.now();
  await collection<ChatMessage>(COL.chatMessages).updateOne(
    { _id: messageId },
    { $set: { content: text, edited_at: editedAt } }
  );

  const updated = { ...msg, content: text, edited_at: editedAt };
  broadcast(id, RT.messageUpdated, { message: updated, conversation_id: id }, await participantsOf(id));
  return NextResponse.json({ ok: true, message: updated });
}

/** Soft-delete your own message (kept for read receipts / reply context). */
export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id, messageId } = await params;

  const msg = await loadMessage(id, messageId);
  if (!msg) return notFound('Message not found');
  if (msg.sender_email !== identity.email) return forbidden('Only the sender can delete this message');

  if (!msg.is_deleted) {
    await collection<ChatMessage>(COL.chatMessages).updateOne(
      { _id: messageId },
      { $set: { is_deleted: true, content: '', attachments: [] } }
    );
    broadcast(id, RT.messageDeleted, { id: messageId, conversation_id: id }, await participantsOf(id));
  }
  return NextResponse.json({ ok: true });
}
