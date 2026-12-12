import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { login, rolePath } from '@/lib/auth';
import { SESSION_COOKIE, COOKIE_OPTS, signSession } from '@/lib/session';

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  const email = typeof body?.email === 'string' ? body.email.trim() : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!email || !password) {
    return NextResponse.json({ message: 'Email and password are required' }, { status: 400 });
  }

  let result;
  try {
    result = await login(email, password);
  } catch (err) {
    return NextResponse.json(
      { message: err instanceof Error ? err.message : 'Login failed' },
      { status: 500 }
    );
  }

  if (!result.ok || !result.claims || !result.clientRole) {
    return NextResponse.json({ message: result.message }, { status: 401 });
  }

  const role = result.clientRole;
  const name = result.name || email.split('@')[0];
  const token = await signSession(result.claims);

  const response = NextResponse.json(
    { role, email: result.claims.email, name, path: rolePath(role) },
    { status: 200 }
  );
  response.cookies.set(SESSION_COOKIE, token, COOKIE_OPTS);
  return response;
}
