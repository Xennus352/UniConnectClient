import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, getDb } from '@/lib/mongo';
import { badRequest, forbidden, notFound, unauth } from '@/lib/route-helpers';
import type { RoomRow } from '@/lib/rooms';
import {
  buildingForSemesterNo,
  parseSectionRoomUpdate,
  resolveSectionRoomAssignments,
  sectionNameFromId,
  sectionRoomId,
  sectionRoomToRecord,
  semesterNoFromId,
  type SectionRoomRecord,
  type SectionRoomRow,
} from '@/lib/section-rooms';
import { loadSectionRoomState } from '@/lib/section-rooms-service';

interface SemesterDoc {
  _id: string;
  semesterNo?: number | null;
}

interface SectionDoc {
  _id: string;
  sectionName?: string | null;
}

/**
 * SectionRoomRecord[] — the complete home-room mapping.
 *
 * Explicit `sectionRooms` overrides are merged with the deterministic default
 * mapping, so the admin UI always shows a room for every real
 * (semester, section) pair. `source` distinguishes an override from a default.
 * Readable by any authenticated role (timetable grids resolve room labels).
 */
export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const state = await loadSectionRoomState(getDb());
  const resolved = resolveSectionRoomAssignments(
    state.rooms,
    state.pairs,
    state.configuredRoomIdByKey,
  );

  const out: SectionRoomRecord[] = resolved.map(({ pair, room, source }) => ({
    semesterId: pair.semesterId,
    semesterNo: pair.semesterNo,
    sectionId: pair.sectionId,
    sectionName: pair.sectionName,
    roomId: room?._id ?? null,
    roomNumber: room?.roomNumber ?? null,
    building: room?.building ?? buildingForSemesterNo(pair.semesterNo),
    capacity: room?.capacity ?? null,
    source,
  }));
  return NextResponse.json(out);
}

/**
 * Create or replace one section home room (admins only).
 *
 * Validation keeps the mapping coherent:
 *   - the semester, section and room must exist,
 *   - the room must be an active CLASS room,
 *   - the room must be in the semester's building (1–4 NEW, 5–8 MAIN),
 *   - a room cannot be the configured home room of two different sections.
 */
export async function PUT(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin') return forbidden('Admins only');

  const body = await request.json().catch(() => null);
  const parsed = parseSectionRoomUpdate(body);
  if (!parsed.ok) return badRequest(parsed.message);
  const { semesterId, sectionId, roomId } = parsed.value;

  const [semester, section, room] = await Promise.all([
    collection<SemesterDoc>(COL.semesters).findOne({ _id: semesterId }),
    collection<SectionDoc>(COL.sections).findOne({ _id: sectionId }),
    collection<RoomRow>(COL.rooms).findOne({ _id: roomId }),
  ]);

  if (!semester) return notFound(`Unknown semester: ${semesterId}`);
  if (!section) return notFound(`Unknown section: ${sectionId}`);
  if (!room) return notFound(`Unknown room: ${roomId}`);
  if (room.isActive === false) return badRequest(`Room ${room.roomNumber} is inactive`);
  if (room.roomType !== 'CLASS') {
    return badRequest(`Room ${room.roomNumber} is a ${room.roomType}; a home room must be a CLASS room`);
  }

  const semesterNo = semester.semesterNo ?? semesterNoFromId(semesterId);
  if (semesterNo === null) {
    return badRequest(`Semester ${semesterId} has no semester number`);
  }
  const expectedBuilding = buildingForSemesterNo(semesterNo);
  if (room.building !== expectedBuilding) {
    return badRequest(
      `Room ${room.roomNumber} is in the ${room.building} building; semester ${semesterNo} uses ${expectedBuilding}`,
    );
  }

  const id = sectionRoomId(semesterId, sectionId);
  const conflict = await collection<SectionRoomRow>(COL.sectionRooms).findOne({
    roomId,
    _id: { $ne: id },
  });
  if (conflict) {
    return NextResponse.json(
      {
        message: `Room ${room.roomNumber} is already the home room for semester ${conflict.semesterNo} / section ${conflict.sectionName}`,
      },
      { status: 409 },
    );
  }

  const now = new Date();
  const sectionName =
    section.sectionName?.trim().toUpperCase() || sectionNameFromId(sectionId);
  const doc: SectionRoomRow = {
    _id: id,
    semesterId,
    semesterNo,
    sectionId,
    sectionName,
    roomId,
    roomNumber: room.roomNumber,
    building: room.building,
    capacity: room.capacity,
    createdAt: now,
    updatedAt: now,
  };

  await collection<SectionRoomRow>(COL.sectionRooms).updateOne(
    { _id: id },
    {
      $set: {
        semesterId,
        semesterNo,
        sectionId,
        sectionName,
        roomId,
        roomNumber: room.roomNumber,
        building: room.building,
        capacity: room.capacity,
        updatedAt: now,
      },
      $setOnInsert: { createdAt: now },
    },
    { upsert: true },
  );

  return NextResponse.json<SectionRoomRecord>(sectionRoomToRecord(doc, room));
}
