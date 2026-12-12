import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, forbidden, notFound } from '@/lib/route-helpers';
import type { Conversation } from '@/lib/types';

type Ctx = { params: Promise<{ id: string }> };

/** All read receipts for a conversation (who read which message). */
export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;

  const conv = await collection<Conversation>(COL.conversations).findOne({ _id: id });
  if (!conv) return notFound('Conversation not found');
  if (!(conv.participant_ids ?? []).some((e) => e.toLowerCase() === identity.email.toLowerCase())) {
    return forbidden('Not a participant');
  }

  const rows = await collection(COL.messageReads)
    .find({ conversation_id: id })
    .sort({ read_at: 1 })
    .toArray();
  return NextResponse.json(rows);
}
