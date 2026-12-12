import 'server-only';
import { NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, newId } from '@/lib/mongo';
import { unauth, forbidden, badRequest } from '@/lib/route-helpers';
import { userToDto, type UserRow } from '@/lib/academic';

const ROLES = new Set(['SYSTEM_ADMIN', 'STAFF', 'STUDENT']);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface UserDoc extends UserRow {
  failedLoginAttempts?: number;
  accountLockedUntil?: string | Date | null;
  updatedAt?: Date;
}

/**
 * UserRecord[] — readable by any authenticated role (the people pickers run
 * this for students too; deliberate deviation from Spring's stricter checks).
 */
export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const rows = await collection<UserRow>(COL.users)
    .find({}, { projection: { passwordHash: 0 } })
    .sort({ email: 1 })
    .toArray();
  return NextResponse.json(rows.map(userToDto));
}

/** Create an account (user management is admin-only in Spring). */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin') return forbidden('Admins only');

  const body = (await request.json().catch(() => null)) as {
    email?: unknown;
    password?: unknown;
    roleName?: unknown;
    isActive?: unknown;
  } | null;

  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!EMAIL_RE.test(email)) return badRequest('A valid email is required');

  const password = typeof body?.password === 'string' ? body.password : '';
  if (password.length < 8) return badRequest('Password must be at least 8 characters');

  const roleName = typeof body?.roleName === 'string' ? body.roleName.trim().toUpperCase() : '';
  if (!ROLES.has(roleName)) return badRequest(`Role not found: ${roleName}`);

  const users = collection<UserDoc>(COL.users);
  if (await users.findOne({ email })) return badRequest('Email is already in use');

  const now = new Date();
  const doc: UserDoc = {
    _id: newId(),
    email,
    passwordHash: await bcrypt.hash(password, 10),
    roleName: roleName as UserRow['roleName'],
    isActive: body?.isActive === undefined ? true : body.isActive === true,
    registrationStatus: 'APPROVED',
    lastLogin: null,
    createdAt: now,
    failedLoginAttempts: 0,
    accountLockedUntil: null,
    updatedAt: now,
  };

  try {
    await users.insertOne(doc);
  } catch (err) {
    if ((err as { code?: number })?.code === 11000) return badRequest('Email is already in use');
    throw err;
  }
  return NextResponse.json(userToDto(doc), { status: 201 });
}
