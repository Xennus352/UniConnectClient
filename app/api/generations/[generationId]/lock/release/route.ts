import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound, badRequest } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';

type Ctx = { params: Promise<{ generationId: string }> };

/**
 * POST /api/generations/[id]/lock/release
 *
 * Release the generation editing lock.
 * - Authenticate and authorize (HOD or admin).
 * - Validate lock ownership before release (owner = caller's user id).
 * - Prevent one user from releasing another user's lock.
 * - Handle stale locks safely (if the lease has already been taken over).
 * - Return meaningful success/failure responses.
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
    return badRequest(
      'You do not hold the current lock. Another operation is editing this timetable.',
    );
  }

  // Release the lease by clearing the owner, kind, and expiration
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
      $set: {
        mutationLeaseOwner: null,
        mutationLeaseKind: null,
        mutationLeaseExpiresAt: null,
      },
    },
  );

  return NextResponse.json({
    generationId,
    locked: false,
    staffId: null,
    staffName: null,
    expiresAt: null,
    lockedByMe: false,
    message: 'Lock released successfully',
  });
}
