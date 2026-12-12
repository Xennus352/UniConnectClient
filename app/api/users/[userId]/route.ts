import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, forbidden, badRequest, notFound } from '@/lib/route-helpers';
import { getUserByEmail, userToDto, type UserRow, type StaffRow, type StudentRow } from '@/lib/academic';

type Ctx = { params: Promise<{ userId: string }> };

const ROLES = new Set(['SYSTEM_ADMIN', 'STAFF', 'STUDENT']);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const RELATED_RECORDS_MESSAGE =
  'Cannot delete this account because it has related records (e.g. attendance, results, or teaching assignments)';

/** Linked teaching assignments / attendance / results — mirrors the FKs Spring enforced. */
async function hasRelatedRecords(userId: string): Promise<boolean> {
  const staff = await collection<StaffRow>(COL.staff).findOne({ userId });
  if (staff) {
    const teaching = await collection(COL.teachingAssignments).countDocuments({ staffId: staff._id });
    if (teaching > 0) return true;
  }

  const student = await collection<StudentRow>(COL.students).findOne({ userId });
  if (student) {
    const [attendance, documents] = await Promise.all([
      collection(COL.attendance).countDocuments({ studentId: student._id }),
      collection(COL.examResultDocuments).countDocuments({ studentId: student._id }),
    ]);
    if (attendance > 0 || documents > 0) return true;
    const legacy = await collection(COL.examResults).countDocuments({ student_id: student._id });
    if (legacy > 0) return true;
  }
  return false;
}

/** Partial update of an account: email / isActive / roleName (admin only). */
export async function PATCH(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin') return forbidden('Admins only');

  const { userId } = await params;
  const users = collection<UserRow>(COL.users);
  const user = await users.findOne({ _id: userId });
  if (!user) return notFound('User not found');

  const body = (await request.json().catch(() => null)) as {
    email?: unknown;
    isActive?: unknown;
    roleName?: unknown;
  } | null;

  const update: Record<string, unknown> = { updatedAt: new Date() };

  if (typeof body?.email === 'string' && body.email.trim() && body.email.trim().toLowerCase() !== user.email) {
    const email = body.email.trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return badRequest('A valid email is required');
    const duplicate = await users.findOne({ email, _id: { $ne: userId } });
    if (duplicate) return badRequest('Email is already in use');
    update.email = email;
  }

  if (typeof body?.isActive === 'boolean') update.isActive = body.isActive;

  if (typeof body?.roleName === 'string' && body.roleName.trim()) {
    const roleName = body.roleName.trim().toUpperCase();
    if (!ROLES.has(roleName)) return badRequest(`Role not found: ${roleName}`);
    update.roleName = roleName;
  }

  try {
    await users.updateOne({ _id: userId }, { $set: update });
  } catch (err) {
    if ((err as { code?: number })?.code === 11000) return badRequest('Email is already in use');
    throw err;
  }
  const updated = await users.findOne({ _id: userId });
  return NextResponse.json(userToDto((updated ?? user) as UserRow));
}

/**
 * Delete an account and its profile rows (student row, or staff row plus its
 * position assignments). Accounts with attendance/results/teaching-assignment
 * history are refused, mirroring the old FK constraints.
 */
export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin') return forbidden('Admins only');

  const { userId } = await params;
  const me = await getUserByEmail(identity.email);
  if (me && me._id === userId) return badRequest('You cannot delete your own account');

  const users = collection<UserRow>(COL.users);
  const user = await users.findOne({ _id: userId });
  if (!user) return notFound('User not found');

  if (await hasRelatedRecords(userId)) return badRequest(RELATED_RECORDS_MESSAGE);

  const staff = await collection<StaffRow>(COL.staff).findOne({ userId });
  if (staff) {
    await collection(COL.staffPositionAssignments).deleteMany({ staffId: staff._id });
    await collection(COL.staff).deleteOne({ _id: staff._id as any });
  }
  await collection(COL.students).deleteOne({ userId: userId as any });
  await users.deleteOne({ _id: userId });

  return new NextResponse(null, { status: 204 });
}
