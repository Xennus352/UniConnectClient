import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { lobbyToResponse, type TimetableLobbyDoc, type TimetableLobbyMemberDoc } from '@/lib/lobby';

interface StaffDoc {
  _id: string;
  staffNo: string;
  staffName: string;
}

type Ctx = { params: Promise<{ lobbyId: string }> };

/** GET /api/timetable-lobbies/[lobbyId] — get one lobby with members. */
export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { lobbyId } = await params;
  const lobby = await collection<TimetableLobbyDoc>(COL.timetableLobbies).findOne({ _id: lobbyId });
  if (!lobby) return notFound('Timetable generation lobby not found');

  const [members, staffDocs] = await Promise.all([
    collection<TimetableLobbyMemberDoc>(COL.timetableLobbyMembers)
      .find({ lobbyId })
      .toArray(),
    collection<StaffDoc>(COL.staff).find({}).toArray(),
  ]);

  const staffLookup = new Map(staffDocs.map((s) => [s._id, { staffNo: s.staffNo, staffName: s.staffName }]));
  return NextResponse.json(lobbyToResponse(lobby, members, staffLookup));
}
