import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, getDb } from '@/lib/mongo';
import { unauth, notFound, badRequest } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';
import { acquireGenerationMutationLease } from '@/lib/generation/mutation-lease';
import type { GenerationRow } from '@/lib/timetable';

interface LockReadResponse {
  generationId: string;
  locked: boolean;
  /** Stable owner token: the caller's user id (or null when unlocked). */
  staffId: string | null;
  staffName: string | null;
  expiresAt: string | null;
  /** True when the calling user holds this lock. */
  lockedByMe: boolean;
}

type Ctx = { params: Promise<{ generationId: string }> };

/**
 * GET /api/generations/[id]/lock
 *
 * Return the current editing lock status for the generation.
 * - Authenticate the user.
 * - Verify the user can access the generation.
 * - Read the mutation lease state from the generation document.
 * - Return whether the lock is currently held, by whom, and when it expires.
 * - Handle missing generation gracefully.
 */
export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { generationId } = await params;

  // Verify the generation exists
  const generation = await collection<{ _id: string }>(COL.generationSessions).findOne({
    _id: generationId,
  });
  if (!generation) return notFound('Generation not found');

  // Read the current mutation lease state without acquiring
  const leaseDoc = await collection<{
    _id: string;
    mutationLeaseOwner?: string | null;
    mutationLeaseKind?: string | null;
    mutationLeaseExpiresAt?: Date | null;
    draftRevision?: number | null;
  }>(COL.generationSessions).findOne(
    { _id: generationId },
    {
      projection: {
        mutationLeaseOwner: 1,
        mutationLeaseKind: 1,
        mutationLeaseExpiresAt: 1,
        draftRevision: 1,
      },
    },
  );

  const locked = !!(
    leaseDoc?.mutationLeaseOwner &&
    leaseDoc.mutationLeaseExpiresAt &&
    leaseDoc.mutationLeaseExpiresAt > new Date()
  );
  const owner = leaseDoc?.mutationLeaseOwner ?? null;

  // Look up the holder's display name if locked (owner can be either a
  // userId or a legacy staffId — match either).
  let staffName: string | null = null;
  if (locked && owner) {
    const staffCol = collection(COL.staff);
    const staff = await staffCol.findOne(
      { $or: [{ staffId: owner }, { userId: owner }] } as never,
      { projection: { staffName: 1 } },
    );
    staffName = (staff as { staffName?: string } | null)?.staffName ?? null;
  }

  return NextResponse.json<LockReadResponse>({
    generationId,
    locked,
    staffId: owner,
    staffName,
    expiresAt: leaseDoc?.mutationLeaseExpiresAt?.toISOString() ?? null,
    lockedByMe: locked && owner === identity.userId,
  });
}

/**
 * POST /api/generations/[id]/lock
 *
 * Acquire the generation editing lock (EDIT mutation lease).
 * - Authenticate and authorize (HOD or admin).
 * - Acquire the generation mutation lease with kind='EDIT'.
 * - The conditional findOneAndUpdate serializes access — only one caller wins.
 * - The lease owner is the caller's user id, so heartbeat/release and the
 *   frontend can verify ownership without any staff profile.
 * - Return meaningful conflict responses for the loser.
 */
export async function POST(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { generationId } = await params;

  // Verify the generation exists and user has access
  const generation = await collection<GenerationRow>(COL.generationSessions).findOne({
    _id: generationId,
  });
  if (!generation) return notFound('Generation not found');

  const privileged = identity.role === 'admin' || (await requireHodOrAdmin(identity)).ok;
  if (!privileged) {
    return NextResponse.json({ message: 'Forbidden' }, { status: 403 });
  }

  // Acquire the generation mutation lease (EDIT kind). Owner = caller user id,
  // which is what heartbeat/release compare against.
  const ownerId = identity.userId;
  const mutationResult = await acquireGenerationMutationLease(getDb(), {
    generationId,
    kind: 'EDIT',
    now: new Date(),
    owner: ownerId,
  });

  if (!mutationResult.ok) {
    if (mutationResult.reason === 'not_found') return notFound('Generation not found');
    if (mutationResult.reason === 'locked') {
      // Idempotent acquisition: if this same user already owns the live EDIT
      // lease, report it as held instead of failing. This happens naturally in
      // development (React StrictMode mounts effects twice, so two lock ticks
      // can race) and when the same user has the workspace open in two tabs.
      // No fence/revision is bumped — this is a read-back, not a new edit.
      const now = new Date();
      const existing = await collection<{
        _id: string;
        mutationLeaseOwner?: string | null;
        mutationLeaseKind?: string | null;
        mutationLeaseExpiresAt?: Date | null;
        mutationFence?: number | null;
      }>(COL.generationSessions).findOne(
        {
          _id: generationId,
          mutationLeaseOwner: ownerId,
          mutationLeaseKind: 'EDIT',
          mutationLeaseExpiresAt: { $gt: now },
        },
        {
          projection: {
            mutationLeaseOwner: 1,
            mutationLeaseKind: 1,
            mutationLeaseExpiresAt: 1,
            mutationFence: 1,
          },
        },
      );
      if (existing) {
        return NextResponse.json({
          generationId,
          locked: true,
          staffId: ownerId,
          staffName: await getStaffName(ownerId),
          expiresAt: existing.mutationLeaseExpiresAt?.toISOString() ?? null,
          fence: existing.mutationFence ?? 0,
          kind: 'EDIT',
          lockedByMe: true,
        });
      }
      return badRequest(
        'Generation is locked by another operation. Wait for the current editor to finish or retry later.',
      );
    }
    if (mutationResult.reason === 'not_editable') {
      return badRequest(`Generation cannot be edited in status '${mutationResult.currentStatus}'`);
    }
    if (mutationResult.reason === 'status') {
      return badRequest(`Lock acquisition not allowed in status '${mutationResult.currentStatus}'`);
    }
    return badRequest(`Failed to acquire lock: ${mutationResult.reason}`);
  }

  const lease = mutationResult.lease;

  return NextResponse.json({
    generationId,
    locked: true,
    staffId: ownerId,
    staffName: await getStaffName(ownerId),
    expiresAt: lease.expiresAt.toISOString(),
    fence: lease.fence,
    kind: lease.kind,
    lockedByMe: true,
  });
}

/** Helper: look up display name for an owner id (userId or staffId). */
async function getStaffName(ownerId: string): Promise<string | null> {
  const staffCol = collection(COL.staff);
  const staff = await staffCol.findOne(
    { $or: [{ staffId: ownerId }, { userId: ownerId }] } as never,
    { projection: { staffName: 1 } },
  );
  return (staff as { staffName?: string } | null)?.staffName ?? null;
}
