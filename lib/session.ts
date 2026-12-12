// Edge-safe session helpers: sign/verify a stateless JWT stored in an httpOnly
// cookie. Kept free of `server-only`, `next/headers` and the Mongo driver so it
// can also run inside the middleware (`proxy.ts`).
import { SignJWT, jwtVerify } from 'jose';

export const SESSION_COOKIE = 'uniconnect_session';
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;

export const COOKIE_OPTS = {
  path: '/',
  maxAge: SESSION_TTL_SECONDS,
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: process.env.NODE_ENV === 'production',
};

export interface SessionClaims {
  userId: string;
  email: string;
  name: string;
  role: string;
}

export interface SessionIdentity {
  email: string;
  name: string;
  role: string;
  initials: string;
  /** The authenticated user's _id (Mongo users collection). For STAFF roles this
   * is the user account id, not the staff profile id. Use staff._id from
   * requireHodOrAdmin() when you need the staff profile id for HOD-led actions. */
  userId: string;
}

function secretKey(): Uint8Array {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error('SESSION_SECRET is not set (see .env.local.example)');
  return new TextEncoder().encode(secret);
}

export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return (name || '??').slice(0, 2).toUpperCase();
}

export async function signSession(claims: SessionClaims): Promise<string> {
  return new SignJWT({ userId: claims.userId, email: claims.email, name: claims.name, role: claims.role })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_TTL_SECONDS}s`)
    .sign(secretKey());
}

export async function verifySession(token: string): Promise<SessionClaims | null> {
  try {
    const { payload } = await jwtVerify(token, secretKey(), { algorithms: ['HS256'] });
    if (typeof payload.email !== 'string' || typeof payload.role !== 'string' || typeof payload.userId !== 'string') return null;
    return {
      userId: typeof payload.userId === 'string' ? payload.userId : '',
      email: payload.email,
      name: typeof payload.name === 'string' && payload.name ? payload.name : payload.email.split('@')[0],
      role: payload.role,
    };
  } catch {
    return null;
  }
}

export function claimsToIdentity(claims: SessionClaims): SessionIdentity {
  return {
    email: claims.email,
    name: claims.name,
    role: claims.role,
    initials: initialsOf(claims.name),
    userId: claims.userId,
  };
}
