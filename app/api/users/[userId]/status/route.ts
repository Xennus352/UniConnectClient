import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, forbidden, badRequest, notFound } from '@/lib/route-helpers';
import { userToDto, type UserRow } from '@/lib/academic';

type Ctx = { params: Promise<{ userId: string }> };

const REGISTRATION_STATUSES = new Set(['PENDING', 'APPROVED', 'REJECTED']);

/**
 * Update an account's active flag (and optionally its registration status) —
 * mirrors Spring's PATCH /api/users/{userId}/status. Admin only.
 */
export async function PATCH(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin') return forbidden('Admins only');

  const { userId } = await params;
  const users = collection<UserRow>(COL.users);
  const user = await users.findOne({ _id: userId });
  if (!user) return notFound('User not found');

  const body = (await request.json().catch(() => null)) as {
    isActive?: unknown;
    registrationStatus?: unknown;
  } | null;

  const update: Record<string, unknown> = { updatedAt: new Date() };
  if (typeof body?.isActive === 'boolean') update.isActive = body.isActive;

  if (typeof body?.registrationStatus === 'string' && body.registrationStatus.trim()) {
    const status = body.registrationStatus.trim().toUpperCase();
    if (!REGISTRATION_STATUSES.has(status)) return badRequest(`Unknown registration status: ${status}`);
    update.registrationStatus = status;
  }

  if (Object.keys(update).length === 1) return badRequest('Nothing to update');

  await users.updateOne({ _id: userId }, { $set: update });
  const updated = await users.findOne({ _id: userId });
  return NextResponse.json(userToDto((updated ?? user) as UserRow));
}
