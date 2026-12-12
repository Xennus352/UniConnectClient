import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { currentHod } from '@/lib/curriculum';
import {
  validateCancelLobby,
  isAdmin,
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

/** POST /api/timetable-lobbies/[lobbyId]/cancel — cancel an active lobby. */
export async function POST(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { lobbyId } = await params;

  const isAdminLed = isAdmin(identity);
  let callerStaffId: string | null = null;

  if (!isAdminLed) {
    const staff = await currentHod(identity);
    if (!staff) {
      return NextResponse.json({ message: 'Only HOD lecturers can cancel a lobby' }, { status: 403 });
    }
    callerStaffId = staff._id;
  }

  const lobby = await collection<TimetableLobbyDoc>(COL.timetableLobbies).findOne({ _id: lobbyId });
  if (!lobby) return notFound('Timetable generation lobby not found');

  const validation = validateCancelLobby(lobby, callerStaffId, isAdminLed);
  if (!validation.ok) {
    return NextResponse.json({ message: validation.message }, { status: 400 });
  }

  const now = new Date();
  await collection<TimetableLobbyDoc>(COL.timetableLobbies).updateOne(
    { _id: lobbyId },
    { $set: { status: 'CANCELLED', updatedAt: now } },
  );

  const updatedMembers = await collection<TimetableLobbyMemberDoc>(COL.timetableLobbyMembers)
    .find({ lobbyId })
    .toArray();
  const staffDocs = await collection<StaffDoc>(COL.staff).find({}).toArray();
  const staffLookup = new Map(staffDocs.map((s) => [s._id, { staffNo: s.staffNo, staffName: s.staffName }]));

  emitToLobby(lobbyId, 'timetable:event', {
    type: 'LOBBY_CANCELLED',
    lobbyId,
  });

  return NextResponse.json(lobbyToResponse({ ...lobby, status: 'CANCELLED', updatedAt: now }, updatedMembers, staffLookup));
}
