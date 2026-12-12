import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, forbidden, badRequest } from '@/lib/route-helpers';
import { getUserByEmail, type UserRow, type StaffRow, type StudentRow } from '@/lib/academic';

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

/**
 * Delete several accounts at once (admin only). The whole batch is validated
 * up front so nothing is removed when one account is refused, mirroring the
 * transactional Spring behaviour.
 */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin') return forbidden('Admins only');

  const body = (await request.json().catch(() => null)) as { userIds?: unknown } | null;
  const userIds = Array.isArray(body?.userIds)
    ? body.userIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  if (userIds.length === 0) return badRequest('At least one user must be selected');

  const me = await getUserByEmail(identity.email);
  const users = collection<UserRow>(COL.users);

  const targets = await users.find({ _id: { $in: userIds } }).toArray();
  if (targets.length !== new Set(userIds).size) return badRequest('User not found');
  for (const user of targets) {
    if (me && me._id === user._id) return badRequest('You cannot delete your own account');
    if (await hasRelatedRecords(user._id)) {
      return badRequest(`${RELATED_RECORDS_MESSAGE} — ${user.email}`);
    }
  }

  const ids = targets.map((u) => u._id);
  const staffRows = await collection<StaffRow>(COL.staff).find({ userId: { $in: ids } }).toArray();
  if (staffRows.length > 0) {
    const staffIds = staffRows.map((s) => s._id as unknown as string);
    await collection(COL.staffPositionAssignments).deleteMany({ staffId: { $in: staffIds } as any });
    await collection(COL.staff).deleteMany({ _id: { $in: staffIds } as any });
  }
  await collection(COL.students).deleteMany({ userId: { $in: ids } as any });
  await users.deleteMany({ _id: { $in: ids } as any });

  return new NextResponse(null, { status: 204 });
}
