import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound, badRequest } from '@/lib/route-helpers';
import { currentHod } from '@/lib/curriculum';
import {
  validateInviteLobby,
  createMemberDoc,
  lobbyToResponse,
  isAdmin,
  type TimetableLobbyDoc,
  type TimetableLobbyMemberDoc,
} from '@/lib/lobby';
import { emitToLobby } from '@/lib/realtime/emit';

interface StaffDoc {
  _id: string;
  staffNo: string;
  staffName: string;
}

type Ctx = { params: Promise<{ lobbyId: string }> };

interface InviteBody {
  staffId: string;
}

/** POST /api/timetable-lobbies/[lobbyId]/invite — invite an HOD to the lobby. */
export async function POST(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { lobbyId } = await params;

  const isAdminLed = isAdmin(identity);
  let callerStaffId: string | null = null;

  if (!isAdminLed) {
    const staff = await currentHod(identity);
    if (!staff) {
      return NextResponse.json({ message: 'Only HOD lecturers can invite to a lobby' }, { status: 403 });
    }
    callerStaffId = staff._id;
  }

  const lobby = await collection<TimetableLobbyDoc>(COL.timetableLobbies).findOne({ _id: lobbyId });
  if (!lobby) return notFound('Timetable generation lobby not found');

  const members = await collection<TimetableLobbyMemberDoc>(COL.timetableLobbyMembers)
    .find({ lobbyId })
    .toArray();

  const body = (await request.json().catch(() => null)) as InviteBody | null;
  const targetStaffId = typeof body?.staffId === 'string' ? body.staffId : '';
  if (!targetStaffId) {
    return NextResponse.json({ message: 'staffId is required' }, { status: 400 });
  }

  const validation = validateInviteLobby(lobby, members, callerStaffId, targetStaffId);
  if (!validation.ok) {
    return NextResponse.json({ message: validation.message }, { status: 400 });
  }

  // Verify target staff exists
  const target = await collection<StaffDoc>(COL.staff).findOne({ _id: targetStaffId });
  if (!target) return notFound('Staff member not found');

  const now = new Date();
  await collection<TimetableLobbyMemberDoc>(COL.timetableLobbyMembers).insertOne(
    createMemberDoc(lobbyId, targetStaffId, now),
  );

  const updatedMembers = await collection<TimetableLobbyMemberDoc>(COL.timetableLobbyMembers)
    .find({ lobbyId })
    .toArray();
  const staffDocs = await collection<StaffDoc>(COL.staff).find({}).toArray();
  const staffLookup = new Map(staffDocs.map((s) => [s._id, { staffNo: s.staffNo, staffName: s.staffName }]));

  emitToLobby(lobbyId, 'timetable:event', {
    type: 'LOBBY_MEMBER_JOINED',
    lobbyId,
    staffId: targetStaffId,
    staffName: target.staffName,
    invitedAt: now.toISOString(),
  });

  return NextResponse.json(lobbyToResponse(lobby, updatedMembers, staffLookup));
}
