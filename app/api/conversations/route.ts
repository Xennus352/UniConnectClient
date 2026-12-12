import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { withId, unauth } from '@/lib/route-helpers';
import { emitToUsers } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import { GROUP_META_EMAIL } from '@/lib/social';
import type { Conversation, ParticipantMeta } from '@/lib/types';

interface GroupParticipant {
  email: string;
  name: string;
  initials: string;
}

export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const body = (await request.json().catch(() => ({}))) as {
    type?: 'direct' | 'group';
    otherEmail?: string;
    otherName?: string;
    otherInitials?: string;
    groupName?: string;
    participants?: GroupParticipant[];
  };
  const convs = collection<Conversation>(COL.conversations);
  const now = Date.now();

  if (body.type === 'group') {
    const name = (body.groupName ?? '').trim();
    const participants = Array.isArray(body.participants) ? body.participants : [];
    if (!name) return NextResponse.json({ message: 'Group name is required' }, { status: 400 });

    const emails = [
      ...new Set(
        participants
          .map((p) => (p.email ?? '').toLowerCase())
          .filter((e) => e && e !== identity.email.toLowerCase())
      ),
    ];
    if (emails.length < 1) return NextResponse.json({ message: 'Select at least one member' }, { status: 400 });

    const participant_ids = [identity.email, ...emails].sort();
    const memberMeta: ParticipantMeta[] = [];
    for (const p of participants) {
      const email = (p.email ?? '').toLowerCase();
      if (!email || !emails.includes(email)) continue;
      if (memberMeta.some((m) => m.email === email)) continue;
      memberMeta.push({
        email,
        name: p.name || email.split('@')[0],
        initials: p.initials || email.slice(0, 2).toUpperCase(),
      });
    }
    const participant_meta: ParticipantMeta[] = [
      { email: GROUP_META_EMAIL, name, initials: name.slice(0, 2).toUpperCase() },
      { email: identity.email, name: identity.name, initials: identity.initials },
      ...memberMeta,
    ];

    const conv = withId<Omit<Conversation, '_id' | 'id'>>({
      participant_ids,
      status: 'active',
      requested_by: identity.email,
      blocked_by: null,
      participant_meta,
      preview: null,
      unread_map: {},
      hidden_map: {},
      created_at: now,
      last_message_at: now,
    });
    await convs.insertOne(conv);
    emitToUsers(conv.participant_ids, RT.conversationNew, conv);
    return NextResponse.json({ conversationId: conv.id, status: 'active' }, { status: 201 });
  }

  const { otherEmail, otherName, otherInitials } = body;
  if (!otherEmail || otherEmail.toLowerCase() === identity.email.toLowerCase()) {
    return NextResponse.json({ message: 'Invalid participant' }, { status: 400 });
  }
  const oe = otherEmail.toLowerCase();

  const existing = await convs.findOne({
    participant_ids: { $all: [identity.email, oe] },
    $expr: { $eq: [{ $size: '$participant_ids' }, 2] },
  });

  const meta: ParticipantMeta[] = [
    { email: identity.email, name: identity.name, initials: identity.initials },
    { email: oe, name: otherName || oe.split('@')[0], initials: otherInitials || oe.slice(0, 2).toUpperCase() },
  ];

  if (existing) {
    await convs.updateOne(
      { _id: existing.id },
      { $set: { last_message_at: now, participant_meta: meta, status: existing.status === 'blocked' ? existing.status : existing.status } }
    );
    return NextResponse.json({ conversationId: existing.id, status: existing.status });
  }

  const conv = withId<Omit<Conversation, '_id' | 'id'>>({
    participant_ids: [identity.email, oe].sort(),
    status: 'pending',
    requested_by: identity.email,
    blocked_by: null,
    participant_meta: meta,
    preview: null,
    unread_map: {},
    hidden_map: {},
    created_at: now,
    last_message_at: now,
  });
  await convs.insertOne(conv);
  emitToUsers(conv.participant_ids, RT.conversationNew, conv);
  return NextResponse.json({ conversationId: conv.id, status: conv.status }, { status: 201 });
}

export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const rows = await collection<Conversation>(COL.conversations)
    .find({ participant_ids: identity.email })
    .sort({ last_message_at: -1 })
    .toArray();
  return NextResponse.json(rows);
}
