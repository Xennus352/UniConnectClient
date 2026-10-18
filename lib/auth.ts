import 'server-only';
import { cookies } from 'next/headers';
import type { NextRequest } from 'next/server';
import bcrypt from 'bcryptjs';
import { collection, COL } from './mongo';
import {
  SESSION_COOKIE,
  verifySession,
  claimsToIdentity,
  initialsOf,
  type SessionClaims,
  type SessionIdentity,
} from './session';

export type { SessionClaims, SessionIdentity };
export { SESSION_COOKIE, COOKIE_OPTS, signSession } from './session';

export interface UserDoc {
  _id: string;
  email: string;
  passwordHash: string;
  roleName: 'SYSTEM_ADMIN' | 'STAFF' | 'STUDENT';
  isActive: boolean;
  failedLoginAttempts?: number;
  accountLockedUntil?: string | null;
  registrationStatus?: string;
  lastLogin?: string | null;
}

export interface StaffDoc {
  _id: string;
  userId: string;
  staffNo: string;
  staffName: string;
  unitName?: string;
  positions?: string[];
}

export interface StudentDoc {
  _id: string;
  userId: string;
  rollNo: string;
  studentName: string;
  majorCode?: string;
  semesterNo?: number;
  sectionName?: string;
}

/** Read + verify the session cookie (JWT) for the current request. */
export async function getSessionIdentity(req?: NextRequest): Promise<SessionIdentity | null> {
  const raw = req
    ? req.cookies.get(SESSION_COOKIE)?.value
    : (await cookies()).get(SESSION_COOKIE)?.value;
  if (!raw) return null;
  const claims = await verifySession(raw);
  return claims ? claimsToIdentity(claims) : null;
}

export async function getSessionClaims(req?: NextRequest): Promise<SessionClaims | null> {
  const raw = req
    ? req.cookies.get(SESSION_COOKIE)?.value
    : (await cookies()).get(SESSION_COOKIE)?.value;
  if (!raw) return null;
  return verifySession(raw);
}

export function clientRole(roleName: string, unitName?: string): string {
  switch (roleName) {
    case 'SYSTEM_ADMIN':
      return 'admin';
    case 'STUDENT':
      return 'student';
    case 'STAFF':
      return unitName && unitName.toLowerCase().includes('student affair') ? 'student-affair' : 'lecturer';
    default:
      return 'student';
  }
}

export function rolePath(role: string): string {
  switch (role) {
    case 'admin':
      return '/admin';
    case 'student-affair':
      return '/student-affair';
    case 'lecturer':
      return '/lecturer';
    default:
      return '/student';
  }
}

export interface LoginResult {
  ok: boolean;
  status: 'ok' | 'invalid' | 'inactive' | 'locked';
  message: string;
  claims?: SessionClaims;
  clientRole?: string;
  name?: string;
}

/**
 * Verify credentials against the Mongo `users` collection and resolve the
 * display name (staff/student profile) + client-side role.
 */
export async function login(rawEmail: string, password: string): Promise<LoginResult> {
  const email = rawEmail.trim().toLowerCase();
  const users = collection<UserDoc>(COL.users);
  const user = await users.findOne({ email });
  if (!user) return { ok: false, status: 'invalid', message: 'Invalid email or password' };

  if (user.accountLockedUntil && new Date(user.accountLockedUntil).getTime() > Date.now()) {
    return { ok: false, status: 'locked', message: 'Account is temporarily locked. Try again later.' };
  }
  if (user.isActive === false) {
    return { ok: false, status: 'inactive', message: 'Account is inactive' };
  }

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    await users.updateOne(
      { _id: user._id },
      { $inc: { failedLoginAttempts: 1 }, $set: { updatedAt: new Date() } }
    );
    return { ok: false, status: 'invalid', message: 'Invalid email or password' };
  }

  let name = email.split('@')[0];
  let unitName: string | undefined;

  if (user.roleName === 'STAFF') {
    const staff = await collection<StaffDoc>(COL.staff).findOne({ userId: user._id });
    if (staff?.staffName) name = staff.staffName;
    if (staff?.unitName) unitName = staff.unitName;
  } else if (user.roleName === 'STUDENT') {
    const student = await collection<StudentDoc>(COL.students).findOne({ userId: user._id });
    if (student?.studentName) name = student.studentName;
  }

  await users.updateOne(
    { _id: user._id },
    { $set: { failedLoginAttempts: 0, lastLogin: new Date().toISOString(), updatedAt: new Date() } }
  );

  const resolvedRole = clientRole(user.roleName, unitName);
  const claims: SessionClaims = { userId: user._id, email: user.email, name, role: resolvedRole };
  return {
    ok: true,
    status: 'ok',
    message: 'ok',
    claims,
    clientRole: resolvedRole,
    name,
  };
}

export { initialsOf };
