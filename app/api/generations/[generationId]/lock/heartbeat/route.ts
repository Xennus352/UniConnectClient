import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound, badRequest } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';

type Ctx = { params: Promise<{ generationId: string }> };

/**
 * POST /api/generations/[id]/lock/heartbeat
 *
 * Renew the generation editing lock lease.
 * - Authenticate and authorize (HOD or admin).
 * - Read the current lease state from the generation document.
 * - Verify the caller still owns the lease (owner = caller's user id).
 * - Extend the lease expiration to extend the window.
 * - Return success if still owned, or failure if the lock was lost.
 */
export async function POST(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { generationId } = await params;

  // Verify the generation exists and user has access
  const generation = await collection<{ _id: string }>(COL.generationSessions).findOne({
    _id: generationId,
  });
  if (!generation) return notFound('Generation not found');

  const privileged = identity.role === 'admin' || (await requireHodOrAdmin(identity)).ok;
  if (!privileged) {
    return NextResponse.json({ message: 'Forbidden' }, { status: 403 });
  }

  // Read the current lease state
  const leaseDoc = await collection<{
    _id: string;
    mutationLeaseOwner?: string | null;
    mutationLeaseKind?: string | null;
    mutationLeaseExpiresAt?: Date | null;
    mutationFence?: number | null;
  }>(COL.generationSessions).findOne(
    { _id: generationId },
    {
      projection: {
        mutationLeaseOwner: 1,
        mutationLeaseKind: 1,
        mutationLeaseExpiresAt: 1,
        mutationFence: 1,
      },
    },
  );

  if (!leaseDoc?.mutationLeaseOwner) {
    return badRequest('No lock is currently held');
  }

  // Verify the caller owns the current lease (owner = caller's user id)
  const callerId = identity.userId;
  if (leaseDoc.mutationLeaseOwner !== callerId) {
    return badRequest('You do not hold the current lock');
  }

  // Extend the lease expiration (1 minute from now), keeping the same owner/fence
  const newExpiresAt = new Date(Date.now() + 60_000);
  await collection<{
    _id: string;
    mutationLeaseOwner?: string | null;
    mutationLeaseKind?: string | null;
    mutationFence?: number | null;
  }>(COL.generationSessions).updateOne(
    {
      _id: generationId,
      mutationLeaseOwner: leaseDoc.mutationLeaseOwner,
      mutationLeaseKind: leaseDoc.mutationLeaseKind,
      mutationFence: leaseDoc.mutationFence,
    },
    {
      $set: { mutationLeaseExpiresAt: newExpiresAt },
    },
  );

  // Look up the holder's display name
  const staffCol = collection(COL.staff);
  const staff = await staffCol.findOne(
    { $or: [{ staffId: callerId }, { userId: callerId }] } as never,
    { projection: { staffName: 1 } },
  );
  const staffName = (staff as { staffName?: string } | null)?.staffName ?? null;

  return NextResponse.json({
    generationId,
    locked: true,
    staffId: callerId,
    staffName,
    expiresAt: newExpiresAt.toISOString(),
    fence: leaseDoc.mutationFence ?? null,
    lockedByMe: true,
  });
}
