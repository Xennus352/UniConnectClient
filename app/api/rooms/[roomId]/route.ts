import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, forbidden, notFound, badRequest } from '@/lib/route-helpers';
import { roomToDto, parseRoomInput, type RoomRow } from '@/lib/rooms';
import type { RoomRecord } from '@/components/shared/api';

type Ctx = { params: Promise<{ roomId: string }> };

/** RoomRecord of one room — readable by any authenticated role. */
export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { roomId } = await params;
  const room = await collection<RoomRow>(COL.rooms).findOne({ _id: roomId });
  if (!room) return notFound('Room not found');
  return NextResponse.json<RoomRecord>(roomToDto(room));
}

/** Update a room. Partial payloads are accepted (only sent fields change). */
export async function PUT(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin') return forbidden('Admins only');

  const { roomId } = await params;
  const rooms = collection<RoomRow>(COL.rooms);
  const existing = await rooms.findOne({ _id: roomId });
  if (!existing) return notFound('Room not found');

  const parsed = parseRoomInput(await request.json().catch(() => null));
  if (!parsed.ok) return badRequest(parsed.message);

  const next = { ...existing, ...parsed.value };

  // (building, roomNumber) is unique — reject a clash with a *different* room.
  const clash = await rooms.findOne({
    _id: { $ne: roomId },
    building: next.building,
    roomNumber: next.roomNumber,
  });
  if (clash) {
    return NextResponse.json(
      { message: `Room ${next.roomNumber} already exists in ${next.building}` },
      { status: 409 }
    );
  }

  await rooms.updateOne({ _id: roomId }, { $set: { ...parsed.value, updatedAt: new Date() } });
  return NextResponse.json<RoomRecord>(roomToDto({ ...next, updatedAt: new Date() }));
}

/**
 * Delete a room. Refused while any non-cancelled schedule still uses it — the
 * alternative (silently orphaning `classSchedules.roomId`) would leave published
 * timetables pointing at a room that no longer exists. Deactivate instead.
 */
export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin') return forbidden('Admins only');

  const { roomId } = await params;
  const rooms = collection<RoomRow>(COL.rooms);
  const room = await rooms.findOne({ _id: roomId });
  if (!room) return notFound('Room not found');

  const inUse = await collection<{ _id: string }>(COL.classSchedules).countDocuments({
    roomId,
    scheduleStatus: { $ne: 'CANCELLED' },
  });
  if (inUse > 0) {
    return NextResponse.json(
      {
        message: `Room ${room.roomNumber} is used by ${inUse} schedule${inUse === 1 ? '' : 's'} — deactivate it instead`,
      },
      { status: 409 }
    );
  }

  await rooms.deleteOne({ _id: roomId });
  return new NextResponse(null, { status: 204 });
}
