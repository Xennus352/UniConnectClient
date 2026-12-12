import 'server-only';
import { NextResponse } from 'next/server';
import type { Document } from 'mongodb';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, getDb } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { currentHod } from '@/lib/curriculum';
import type { LobbyStatus } from '@/components/shared/api';
import {
  validateGenerateLobby,
  isAdmin,
  lobbyToResponse,
  type TimetableLobbyDoc,
  type TimetableLobbyMemberDoc,
} from '@/lib/lobby';
import { GenerationLifecycleCoordinator } from '@/lib/generation/lifecycle-coordinator';
import { generateCryptoSeed } from '@/lib/generation/seed';
import { isGenerationMutationLocked } from '@/lib/generation/mutation-lease';
import type { GenerationDoc } from '@/lib/generation/worker';
import { emitToLobby } from '@/lib/realtime/emit';

interface StaffDoc {
  _id: string;
  staffNo: string;
  staffName: string;
}

interface LobbyRecord extends TimetableLobbyDoc {
  memberIds?: string[] | null;
}

type Ctx = { params: Promise<{ lobbyId: string }> };

/**
 * Load member rows, falling back to the legacy embedded `memberIds` array.
 *
 * The clone's 18 legacy lobbies store membership only as `memberIds`; the
 * `timetableLobbyMembers` collection is empty. The embedded array does not
 * record invite/join timestamps, so legacy members are treated as joined once
 * the lobby has started generating (or immediately when it is still OPEN, to
 * avoid a permanently blocked readiness check).
 */
async function loadMembers(lobby: LobbyRecord): Promise<TimetableLobbyMemberDoc[]> {
  const rows = await collection<TimetableLobbyMemberDoc>(COL.timetableLobbyMembers)
    .find({ lobbyId: lobby._id })
    .toArray();
  if (rows.length > 0) return rows;

  const legacy = lobby.memberIds ?? [];
  if (legacy.length === 0) return [];
  const joinedAt = lobby.status === 'OPEN' ? lobby.createdAt : lobby.updatedAt;
  return legacy.map((staffId) => ({
    _id: `legacy:${lobby._id}:${staffId}`,
    lobbyId: lobby._id,
    staffId,
    invitedAt: lobby.createdAt,
    joinedAt,
  }));
}

/** POST /api/timetable-lobbies/[lobbyId]/generate — start timetable management from a lobby.
 *
 * HOD-led: requires all invited HODs to have joined (readiness rule).
 * Admin-led: bypasses readiness rule — admin can start generation immediately.
 *
 * Creates (or reuses) the shared PENDING generation session linked to the lobby
 * and transitions the lobby to GENERATING. This deliberately does NOT enqueue a
 * solver job: the joined HODs are navigated into the shared workspace, where the
 * leader selects the exam term, semesters and sections and presses Generate.
 * (Mirrors TimetableLobbyService.generate in the Java backend.)
 */
export async function POST(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { lobbyId } = await params;

  const isAdminLed = isAdmin(identity);
  let callerStaffId: string | null = null;

  if (!isAdminLed) {
    const staff = await currentHod(identity);
    if (!staff) {
      return NextResponse.json(
        { message: 'Only HOD lecturers can start generation from a lobby' },
        { status: 403 },
      );
    }
    callerStaffId = staff._id;
  }

  const lobby = await collection<LobbyRecord>(COL.timetableLobbies).findOne({ _id: lobbyId });
  if (!lobby) return notFound('Timetable generation lobby not found');

  const members = await loadMembers(lobby);
  const validation = validateGenerateLobby(lobby, members, callerStaffId, isAdminLed);
  if (!validation.ok) {
    return NextResponse.json({ message: validation.message }, { status: 400 });
  }

  const now = new Date();
  const coordinator = new GenerationLifecycleCoordinator(getDb());

  // Create or reuse the generation session linked to this lobby.
  let generation: GenerationDoc | null = null;
  if (lobby.generationId) {
    generation = await collection<GenerationDoc & Document>(COL.generationSessions).findOne({
      _id: lobby.generationId,
    });
  }

  if (generation?.status === 'PUBLISHED') {
    return NextResponse.json(
      { message: 'A published timetable cannot be regenerated' },
      { status: 409 },
    );
  }

  if (generation && (await isGenerationMutationLocked(getDb(), generation._id))) {
    return NextResponse.json(
      {
        message:
          'The timetable draft is being edited or published; retry generation when that operation finishes',
        lobbyId,
        generationId: generation._id,
      },
      { status: 409 },
    );
  }

  if (!generation) {
    generation = {
      _id: crypto.randomUUID(),
      termId: lobby.termId,
      generatedByStaffId: callerStaffId ?? identity.userId,
      generatedByRole: isAdminLed ? 'admin' : 'hod',
      status: 'PENDING',
      randomSeed: generateCryptoSeed(),
      generationAttemptId: null,
      leaseExpiresAt: null,
      startedAt: null,
      publishedAt: null,
      finishedAt: null,
      createdAt: now,
      failureReport: null,
      scope: null,
      scopeJson: null,
    };
    await collection<GenerationDoc & Document>(COL.generationSessions).insertOne(generation);
    await collection<LobbyRecord>(COL.timetableLobbies).updateOne(
      { _id: lobbyId },
      { $set: { generationId: generation._id, updatedAt: now } },
    );
  }

  const marked = await coordinator.markLobbyGenerating(lobbyId, generation._id);
  if (!marked) {
    return NextResponse.json(
      { message: 'Lobby is no longer active', lobbyId },
      { status: 409 },
    );
  }

  const updatedLobby: LobbyRecord = {
    ...lobby,
    status: 'GENERATING' as LobbyStatus,
    generationId: generation._id,
    updatedAt: now,
  };
  const updatedMembers = await loadMembers(updatedLobby);
  const staffDocs = await collection<StaffDoc>(COL.staff).find({}).toArray();
  const staffLookup = new Map(
    staffDocs.map((s) => [s._id, { staffNo: s.staffNo, staffName: s.staffName }]),
  );

  // Realtime: notify lobby room that management started (after DB writes).
  emitToLobby(lobbyId, 'timetable:event', {
    type: 'TIMETABLE_MANAGEMENT_STARTED',
    lobbyId,
    generationId: generation._id,
    termId: lobby.termId,
    initiatedBy: isAdminLed ? 'admin' : 'hod',
    initiatedByStaffId: callerStaffId,
  });

  return NextResponse.json(lobbyToResponse(updatedLobby, updatedMembers, staffLookup));
}
