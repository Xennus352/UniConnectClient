import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { unauth, notFound } from '@/lib/route-helpers';
import { getUserByEmail, userToDto } from '@/lib/academic';

/** UserRecord of the signed-in user (any authenticated role). */
export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const user = await getUserByEmail(identity.email);
  if (!user) return notFound('User not found');
  return NextResponse.json(userToDto(user));
}
