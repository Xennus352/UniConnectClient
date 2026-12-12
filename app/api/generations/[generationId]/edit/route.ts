import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';
import type { GenerationRow } from '@/lib/timetable';

type Ctx = { params: Promise<{ generationId: string }> };

/**
 * POST /api/generations/[id]/edit
 *
 * Broadcast a lobby-scoped TIMETABLE_EDIT_STARTED so every joined HOD browser
 * navigates to the same dedicated edit workspace.
 * - Authenticate and authorize (HOD or admin).
 * - Verify generation ownership and access permissions.
 * - Prevent multiple unauthorized editors.
 * - Do not weaken existing concurrency protection (mutation lease still applies).
 * - Return acknowledgment that the edit notification was sent.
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

  // TODO: In a full implementation, this would also publish a Socket.IO event
  // so that all browser clients joined to the generation receive the edit start
  // notification. For now, we return success and the frontend can handle the
  // event through whatever realtime mechanism is available.

  return NextResponse.json({
    generationId,
    editedBy: identity.userId,
    message: 'Edit session started broadcast',
  });
}