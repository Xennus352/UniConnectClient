import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, forbidden, notFound, badRequest } from '@/lib/route-helpers';
import { emitToUsers } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import { GROUP_META_EMAIL, groupCreatorEmail, isGroupConversation } from '@/lib/social';
import type { Conversation, ChatMessage, ParticipantMeta } from '@/lib/types';

type Ctx = { params: Promise<{ id: string }> };

async function loadConversation(id: string) {
  return collection<Conversation>(COL.conversations).findOne({ _id: id });
}

function isParticipant(conv: Conversation, email: string): boolean {
  return (conv.participant_ids ?? []).some((e) => e.toLowerCase() === email.toLowerCase());
}

function pushToParticipants(conv: Conversation, event: string, payload: unknown): void {
  emitToUsers(conv.participant_ids ?? [], event, payload);
}

export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;

  const conv = await loadConversation(id);
  if (!conv) return notFound('Conversation not found');
  if (!isParticipant(conv, identity.email)) return forbidden('Not a participant');
  return NextResponse.json(conv);
}

export async function PATCH(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;

  const body = (await request.json().catch(() => ({}))) as {
    action?: string;
    status?: string;
    blockedBy?: string | null;
    name?: string;
    email?: string;
    participants?: { email?: string; name?: string; initials?: string }[];
  };

  const convs = collection<Conversation>(COL.conversations);
  const conv = await loadConversation(id);
  if (!conv) return notFound('Conversation not found');
  if (!isParticipant(conv, identity.email)) return forbidden('Not a participant');

  const group = isGroupConversation(conv);
  const creator = groupCreatorEmail(conv);
  const canManageGroup = !group || creator === identity.email || identity.role === 'admin';
  const meta: ParticipantMeta[] = Array.isArray(conv.participant_meta) ? conv.participant_meta : [];
  const now = Date.now();

  switch (body.action) {
    case 'accept': {
      if (group) return badRequest('Groups are created active');
      if (conv.status === 'pending' && conv.requested_by === identity.email) {
        return forbidden('Waiting for the other participant to accept');
      }
      await convs.updateOne({ _id: id }, { $set: { status: 'active' } });
      break;
    }
    case 'reject': {
      if (group) return badRequest('Groups cannot be rejected');
      await convs.deleteOne({ _id: id });
      await collection<ChatMessage>(COL.chatMessages).deleteMany({ conversation_id: id });
      pushToParticipants(conv, RT.conversationDeleted, { id });
      return NextResponse.json({ ok: true, deleted: true });
    }
    case 'block': {
      await convs.updateOne({ _id: id }, { $set: { status: 'blocked', blocked_by: identity.email } });
      break;
    }
    case 'unblock': {
      if (conv.blocked_by && conv.blocked_by !== identity.email && identity.role !== 'admin') {
        return forbidden('You did not block this conversation');
      }
      await convs.updateOne({ _id: id }, { $set: { status: 'active', blocked_by: null } });
      break;
    }
    case 'hide': {
      await convs.updateOne({ _id: id }, { $set: { [`hidden_map.${identity.email}`]: now } });
      return NextResponse.json({ ok: true });
    }
    case 'unhide': {
      await convs.updateOne({ _id: id }, { $unset: { [`hidden_map.${identity.email}`]: '' } });
      return NextResponse.json({ ok: true });
    }
    case 'leave': {
      if (!group) return badRequest('Direct conversations cannot be left');
      const participants = (conv.participant_ids ?? []).filter((e) => e !== identity.email);
      const members = meta.filter((m) => m.email !== identity.email);
      if (participants.length === 0) {
        await convs.deleteOne({ _id: id });
        await collection<ChatMessage>(COL.chatMessages).deleteMany({ conversation_id: id });
        pushToParticipants(conv, RT.conversationDeleted, { id });
        return NextResponse.json({ ok: true, deleted: true });
      }
      await convs.updateOne(
        { _id: id },
        { $set: { participant_ids: participants, participant_meta: members, last_message_at: Date.now() } }
      );
      break;
    }
    case 'rename': {
      if (!group || !canManageGroup) return forbidden('Only the group creator can rename this group');
      const name = (body.name ?? '').trim().slice(0, 60);
      if (!name) return badRequest('Group name cannot be empty');
      const nextMeta = meta.map((m) => (m.email === GROUP_META_EMAIL ? { ...m, name, initials: name.slice(0, 2).toUpperCase() } : m));
      await convs.updateOne({ _id: id }, { $set: { participant_meta: nextMeta } });
      break;
    }
    case 'addMembers': {
      if (!group || !canManageGroup) return forbidden('Only the group creator can add members');
      const incoming = (body.participants ?? [])
        .map((p) => ({
          email: (p.email ?? '').trim().toLowerCase(),
          name: (p.name ?? '').trim() || (p.email ?? '').split('@')[0],
          initials: (p.initials ?? '').trim() || (p.email ?? '').slice(0, 2).toUpperCase(),
        }))
        .filter((p) => p.email && !(conv.participant_ids ?? []).some((e) => e.toLowerCase() === p.email));
      if (incoming.length === 0) return badRequest('No new members');

      // Keep the group's creator slot right after the __GROUP__ marker.
      const markerIdx = meta.findIndex((m) => m.email === GROUP_META_EMAIL);
      const before = markerIdx >= 0 ? meta.slice(0, markerIdx + 2) : meta;
      const after = markerIdx >= 0 ? meta.slice(markerIdx + 2) : [];
      const nextMeta = [...before, ...incoming, ...after];
      await convs.updateOne(
        { _id: id },
        { $set: { participant_ids: [...(conv.participant_ids ?? []), ...incoming.map((p) => p.email)], participant_meta: nextMeta } }
      );
      break;
    }
    case 'removeMember': {
      if (!group || !canManageGroup) return forbidden('Only the group creator can remove members');
      const email = (body.email ?? '').trim().toLowerCase();
      if (!email || email === creator) return badRequest('Cannot remove this member');
      await convs.updateOne(
        { _id: id },
        {
          $set: {
            participant_ids: (conv.participant_ids ?? []).filter((e) => e.toLowerCase() !== email),
            participant_meta: meta.filter((m) => m.email.toLowerCase() !== email),
          },
        }
      );
      break;
    }
    default: {
      // Legacy shape: { status, blockedBy }.
      const $set: Record<string, unknown> = {};
      if (body.status === 'active' || body.status === 'blocked' || body.status === 'pending') $set.status = body.status;
      if (body.blockedBy !== undefined) $set.blocked_by = body.blockedBy;
      if (Object.keys($set).length === 0) return badRequest('Nothing to update');
      await convs.updateOne({ _id: id }, { $set });
      break;
    }
  }

  const updated = await loadConversation(id);
  if (updated) pushToParticipants(updated, RT.conversationUpdated, updated);
  return NextResponse.json({ ok: true, conversation: updated });
}

export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;

  const convs = collection<Conversation>(COL.conversations);
  const conv = await loadConversation(id);
  if (!conv) return notFound('Conversation not found');

  const group = isGroupConversation(conv);
  const creator = groupCreatorEmail(conv);
  const allowed =
    identity.role === 'admin' ||
    (!group && isParticipant(conv, identity.email)) ||
    (group && creator === identity.email);
  if (!allowed) return forbidden('Only the group creator can delete this group');

  await convs.deleteOne({ _id: id });
  await collection<ChatMessage>(COL.chatMessages).deleteMany({ conversation_id: id });
  pushToParticipants(conv, RT.conversationDeleted, { id });
  return NextResponse.json({ ok: true });
}
