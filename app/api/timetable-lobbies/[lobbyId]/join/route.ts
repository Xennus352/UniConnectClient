import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound, badRequest } from '@/lib/route-helpers';
import { currentHod } from '@/lib/curriculum';
import {
  validateJoinLobby,
  createMemberDoc,
  lobbyToResponse,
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

/** POST /api/timetable-lobbies/[lobbyId]/join — join an invited lobby. */
export async function POST(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { lobbyId } = await params;

  const staff = await currentHod(identity);
  if (!staff) {
    return NextResponse.json({ message: 'Only HOD lecturers can join a lobby' }, { status: 403 });
  }
  const callerStaffId = staff._id;

  const lobby = await collection<TimetableLobbyDoc>(COL.timetableLobbies).findOne({ _id: lobbyId });
  if (!lobby) return notFound('Timetable generation lobby not found');

  const members = await collection<TimetableLobbyMemberDoc>(COL.timetableLobbyMembers)
    .find({ lobbyId })
    .toArray();

  const validation = validateJoinLobby(lobby, members, callerStaffId);
  if (!validation.ok) {
    return NextResponse.json({ message: validation.message }, { status: 400 });
  }

  const now = new Date();
  await collection<TimetableLobbyMemberDoc>(COL.timetableLobbyMembers).updateOne(
    { lobbyId, staffId: callerStaffId },
    { $set: { joinedAt: now } },
  );

  const updatedMembers = await collection<TimetableLobbyMemberDoc>(COL.timetableLobbyMembers)
    .find({ lobbyId })
    .toArray();
  const staffDocs = await collection<StaffDoc>(COL.staff).find({}).toArray();
  const staffLookup = new Map(staffDocs.map((s) => [s._id, { staffNo: s.staffNo, staffName: s.staffName }]));

  // Realtime: notify lobby room that a member joined
  emitToLobby(lobbyId, 'timetable:event', {
    type: 'LOBBY_MEMBER_JOINED',
    lobbyId,
    staffId: callerStaffId,
    staffName: staff.staffName,
    joinedAt: now.toISOString(),
  });

  return NextResponse.json(lobbyToResponse(lobby, updatedMembers, staffLookup));
}
