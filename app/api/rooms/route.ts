import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, newId } from '@/lib/mongo';
import { unauth, forbidden, badRequest } from '@/lib/route-helpers';
import { roomToDto, parseRoomInput, isBuilding, isRoomType, type RoomRow } from '@/lib/rooms';
import type { RoomRecord } from '@/components/shared/api';

/**
 * RoomRecord[] — readable by any authenticated role (the timetable grids resolve
 * room labels for students too).
 *
 * Optional filters: `?building=MAIN|NEW`, `?roomType=CLASS|LAB|THEATRE`,
 * `?isActive=true|false` (default: active rooms only).
 */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const params = new URL(request.url).searchParams;
  const building = params.get('building');
  const roomType = params.get('roomType');
  const isActive = params.get('isActive');

  if (isActive !== null && isActive !== 'true' && isActive !== 'false') {
    return badRequest("isActive must be 'true' or 'false'");
  }

  const filter: Record<string, unknown> = {};
  if (building) {
    if (!isBuilding(building.toUpperCase())) return badRequest(`Unknown building: ${building}`);
    filter.building = building.toUpperCase();
  }
  if (roomType) {
    if (!isRoomType(roomType.toUpperCase())) return badRequest(`Unknown room type: ${roomType}`);
    filter.roomType = roomType.toUpperCase();
  }
  // A room is schedulable unless explicitly deactivated, so "active" (the
  // default) treats a missing `isActive` field as true.
  filter.isActive = isActive === 'false' ? false : { $ne: false };

  const rows = await collection<RoomRow>(COL.rooms)
    .find(filter)
    .sort({ building: 1, roomNumber: 1 })
    .toArray();
  return NextResponse.json(rows.map(roomToDto));
}

/** Create a room (timetable structure is managed by admins). */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin') return forbidden('Admins only');

  const body = await request.json().catch(() => null);
  const parsed = parseRoomInput(body);
  if (!parsed.ok) return badRequest(parsed.message);

  const { roomNumber, roomType, building, capacity } = parsed.value;
  if (!roomNumber || !roomType || !building || capacity === undefined) {
    return badRequest('roomNumber, roomType, building and capacity are required');
  }

  const rooms = collection<RoomRow>(COL.rooms);
  const now = new Date();
  const doc: RoomRow = {
    _id: newId(),
    roomNumber,
    roomType,
    building,
    capacity,
    isActive: parsed.value.isActive ?? true,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await rooms.insertOne(doc);
  } catch (err) {
    if ((err as { code?: number })?.code === 11000) {
      return NextResponse.json(
        { message: `Room ${roomNumber} already exists in ${building}` },
        { status: 409 }
      );
    }
    throw err;
  }
  return NextResponse.json<RoomRecord>(roomToDto(doc), { status: 201 });
}
