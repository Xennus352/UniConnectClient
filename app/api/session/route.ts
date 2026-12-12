import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE, verifySession, claimsToIdentity } from '@/lib/session';

export async function GET() {
  const store = await cookies();
  const raw = store.get(SESSION_COOKIE)?.value;
  if (!raw) return NextResponse.json({ user: null });
  const claims = await verifySession(raw);
  if (!claims) return NextResponse.json({ user: null });
  return NextResponse.json({ user: claimsToIdentity(claims) });
}
