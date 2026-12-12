import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, badRequest, notFound } from '@/lib/route-helpers';
import { currentHod } from '@/lib/curriculum';
import {
  createLobbyDoc,
  createMemberDoc,
  validateCreateLobby,
  isAdmin,
  lobbyToResponse,
  ACTIVE_LOBBY_STATUSES,
  type TimetableLobbyDoc,
  type TimetableLobbyMemberDoc,
} from '@/lib/lobby';

interface TermRow {
  _id: string;
  academicYear?: number | string | null;
}

interface StaffDoc {
  _id: string;
  staffNo: string;
  staffName: string;
}

interface PositionAssignmentDoc {
  staffId: string;
  positionName: string;
  startDate: string;
  endDate?: string | null;
}

/** GET /api/timetable-lobbies — list all lobbies (newest first). */
export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const lobbies = await collection<TimetableLobbyDoc>(COL.timetableLobbies)
    .find({})
    .sort({ createdAt: -1 })
    .toArray();

  const lobbyIds = lobbies.map((l) => l._id);
  const termIds = [...new Set(lobbies.map((l) => l.termId))];
  const [members, staffDocs, termDocs] = await Promise.all([
    collection<TimetableLobbyMemberDoc>(COL.timetableLobbyMembers)
      .find({ lobbyId: { $in: lobbyIds } })
      .toArray(),
    collection<StaffDoc>(COL.staff).find({}).toArray(),
    termIds.length
      ? collection<TermRow>(COL.academicTerms).find({ _id: { $in: termIds } }).toArray()
      : Promise.resolve([] as TermRow[]),
  ]);

  const yearByTerm = new Map(termDocs.map((term) => [term._id, term.academicYear]));
  const staffLookup = new Map(staffDocs.map((s) => [s._id, { staffNo: s.staffNo, staffName: s.staffName }]));
  const membersByLobby = new Map<string, TimetableLobbyMemberDoc[]>();
  for (const m of members) {
    const arr = membersByLobby.get(m.lobbyId) ?? [];
    arr.push(m);
    membersByLobby.set(m.lobbyId, arr);
  }

  const out = lobbies.map((l) =>
    lobbyToResponse(l, membersByLobby.get(l._id) ?? [], staffLookup, yearByTerm.get(l.termId)),
  );
  return NextResponse.json(out);
}

/** POST /api/timetable-lobbies — create a lobby.
 *
 * HOD-led: caller must be an active HOD lecturer. Leader = caller. Auto-invites
 * every other active HOD lecturer. Leader auto-joins. Generate requires all
 * invited members to have joined.
 *
 * Admin-led: caller must be system admin. No staff profile required.
 * Optionally invites specific HODs via inviteStaffIds[]. Generate bypasses the
 * readiness rule.
 */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const isAdminLed = isAdmin(identity);
  let callerStaffId: string | null = null;

  if (!isAdminLed) {
    const staff = await currentHod(identity);
    if (!staff) {
      return NextResponse.json(
        { message: 'Only HOD lecturers can create a lobby' },
        { status: 403 },
      );
    }
    callerStaffId = staff._id;
  }

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const validation = validateCreateLobby(identity, callerStaffId, isAdminLed, body);
  if (!validation.ok) {
    return NextResponse.json({ message: validation.message }, { status: 400 });
  }

  const termId = typeof body?.termId === 'string' ? body.termId : '';
  if (!termId) {
    return NextResponse.json({ message: 'termId is required' }, { status: 400 });
  }

  const term = await collection<TermRow>(COL.academicTerms).findOne({ _id: termId });
  if (!term) return notFound('Academic term not found');

  // Only one active lobby at a time
  const activeCount = await collection<TimetableLobbyDoc>(COL.timetableLobbies).countDocuments({
    status: { $in: [...ACTIVE_LOBBY_STATUSES] },
  });
  if (activeCount > 0) {
    return NextResponse.json(
      { message: 'Only one timetable generation lobby can be active at a time' },
      { status: 409 },
    );
  }

  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const lobby = createLobbyDoc(termId, callerStaffId, callerStaffId, isAdminLed ? 'admin' : 'hod', now);
  await collection<TimetableLobbyDoc>(COL.timetableLobbies).insertOne(lobby);

  // Leader auto-joins (HOD-led). Admin-led: no staff profile to join.
  const members: TimetableLobbyMemberDoc[] = [];
  if (callerStaffId) {
    members.push(createMemberDoc(lobby._id, callerStaffId, now, now));
  }

  // HOD-led: auto-invite every other active HOD lecturer.
  if (!isAdminLed && callerStaffId) {
    const assignments = await collection<PositionAssignmentDoc>(
      COL.staffPositionAssignments
    ).find({}).toArray();

    const activeAssignments = assignments.filter(
      (pa) => pa.startDate <= today && (!pa.endDate || today <= pa.endDate),
    );

    const hodIds = new Set(
      activeAssignments
        .filter((pa) => pa.positionName === 'HOD')
        .map((pa) => pa.staffId),
    );
    const lecturerIds = new Set(
      activeAssignments
        .filter((pa) => pa.positionName === 'LECTURER')
        .map((pa) => pa.staffId),
    );

    const staffDocs = await collection<StaffDoc>(COL.staff).find({}).toArray();
    for (const s of staffDocs) {
      if (s._id === callerStaffId) continue;
      if (hodIds.has(s._id) && lecturerIds.has(s._id)) {
        members.push(createMemberDoc(lobby._id, s._id, now));
      }
    }
  }

  if (members.length > 0) {
    await collection<TimetableLobbyMemberDoc>(COL.timetableLobbyMembers).insertMany(members);
  }

  const allMembers = await collection<TimetableLobbyMemberDoc>(COL.timetableLobbyMembers)
    .find({ lobbyId: lobby._id })
    .toArray();

  const staffDocs2 = await collection<StaffDoc>(COL.staff).find({}).toArray();
  const staffLookup2 = new Map(staffDocs2.map((s) => [s._id, { staffNo: s.staffNo, staffName: s.staffName }]));

  return NextResponse.json(
    lobbyToResponse(lobby, allMembers, staffLookup2, term.academicYear),
    { status: 201 },
  );
}
