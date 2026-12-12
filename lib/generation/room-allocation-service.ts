// =============================================================================
// lib/generation/room-allocation-service.ts
//
// DB glue between the frozen solver's placements and the pure allocator in
// room-allocation.ts. Server-side only. Used by the generation worker through
// its optional `allocateRooms` hook; HTTP routes do NOT call this.
//
// The home-room mapping is configuration, not schedule data: it is loaded from
// `sectionRooms` and is never written here. If the collection has not been
// seeded yet, a deterministic in-memory mapping is derived from the room
// inventory and the (semester, section) pairs present in this generation.
// =============================================================================

import type { Db } from 'mongodb';
import {
  allocateRooms,
  type AllocationInputRow,
  type RoomAllocRecord,
  type RoomAllocationResult,
} from './room-allocation.ts';
import {
  buildDefaultSectionRoomMapping,
  sectionNameFromId,
  sectionRoomKey,
  semesterNoFromId,
  type SectionRoomPair,
  type SectionRoomRow,
} from '../section-rooms.ts';

// Collection names are inlined here (rather than imported from lib/mongo.ts)
// so this module stays loadable by the plain-node generation dispatcher.
const ROOMS_COLLECTION = 'rooms';
const STUDENTS_COLLECTION = 'students';
const SECTION_ROOMS_COLLECTION = 'sectionRooms';

export interface RoomAllocationReport {
  assigned: number;
  unallocated: number;
  labRows: number;
  classRows: number;
  theatreRows: number;
  /** Single-section lectures placed in their configured home classroom. */
  homeRoomRows: number;
  /** Single-section lectures with no mapping that used the building fallback. */
  fallbackClassRows: number;
  /** Single-section lectures for which no home room could be resolved. */
  missingHomeRoomRows: number;
  capacityUnknownRows: number;
  issues: { rowIndex: number; courseCode: string; reason: string }[];
}

/** Load per-(semesterId, sectionId) student counts into a closure. */
export async function loadCohortCounts(db: Db): Promise<(semesterId: string | null, sectionIds: string[]) => number | null> {
  const counts = new Map<string, number>();
  const agg = await db.collection(STUDENTS_COLLECTION).aggregate([
    { $group: { _id: { semesterId: '$semesterId', sectionId: '$sectionId' }, n: { $sum: 1 } } },
  ]).toArray();
  for (const row of agg) {
    const key = `${row._id?.semesterId ?? 'NULL'}|${row._id?.sectionId ?? 'NULL'}`;
    counts.set(key, row.n ?? 0);
  }
  return (semesterId, sectionIds) => {
    if (!semesterId) return null;
    let sum = 0;
    for (const sectionId of sectionIds) {
      const n = counts.get(`${semesterId}|${sectionId}`);
      if (n === undefined) return null; // unavailable — must NOT invent a headcount
      sum += n;
    }
    return sum;
  };
}

/**
 * Number of active theatres in the room inventory.
 *
 * A combined lecture (two or more sections sharing one delivery) is taught in
 * a theatre, so this count is the physical limit on how many combined lectures
 * may run in the same (day, period). The solver uses it to avoid producing a
 * timetable that the room allocator cannot satisfy.
 */
export async function countActiveTheatres(db: Db): Promise<number> {
  return db.collection(ROOMS_COLLECTION).countDocuments({
    roomType: 'THEATRE',
    isActive: { $ne: false },
  });
}

/**
 * Number of active laboratory rooms in the room inventory.
 *
 * Every LAB session (required or elective) needs its own physical laboratory
 * room, so this count is the physical limit on how many LAB sessions may run
 * in the same (day, period). The solver uses it to avoid producing a timetable
 * that the room allocator cannot satisfy.
 */
export async function countActiveLabs(db: Db): Promise<number> {
  return db.collection(ROOMS_COLLECTION).countDocuments({
    roomType: 'LAB',
    isActive: { $ne: false },
  });
}

/** Distinct (semester, section) pairs carried by the solver rows. */
export function collectSectionRoomPairs(rows: AllocationInputRow[]): SectionRoomPair[] {  const out = new Map<string, SectionRoomPair>();
  for (const row of rows) {
    if (row.scheduleType !== 'COURSE' || !row.semesterId) continue;
    const semesterNo = row.semesterNo ?? semesterNoFromId(row.semesterId);
    if (semesterNo === null) continue;
    for (const sectionId of row.sectionIds) {
      const key = sectionRoomKey(row.semesterId, sectionId);
      if (out.has(key)) continue;
      out.set(key, {
        semesterId: row.semesterId,
        semesterNo,
        sectionId,
        sectionName: sectionNameFromId(sectionId),
      });
    }
  }
  return [...out.values()];
}

export async function allocateRoomsForGeneration<T extends AllocationInputRow>(
  db: Db,
  rows: T[],
): Promise<RoomAllocationResult<T> & { report: RoomAllocationReport }> {
  const [roomDocs, sectionRoomDocs] = await Promise.all([
    db
      .collection<RoomAllocRecord & { _id: string }>(ROOMS_COLLECTION)
      .find({ isActive: { $ne: false } })
      .toArray(),
    db.collection<SectionRoomRow>(SECTION_ROOMS_COLLECTION).find({}).toArray(),
  ]);
  const cohortOf = await loadCohortCounts(db);

  const rooms: RoomAllocRecord[] = roomDocs.map((r) => ({
    _id: r._id,
    roomNumber: r.roomNumber,
    roomType: r.roomType,
    building: r.building,
    capacity: r.capacity,
    isActive: r.isActive,
  }));
  const roomById = new Map(rooms.map((room) => [room._id, room]));

  // Explicit admin configuration wins. A configured mapping that is no longer
  // valid (deleted room, wrong type/building) is passed through as an
  // unallocatable room so generation fails with a clear issue instead of
  // silently scattering the section to another room.
  const configuredHomeRooms = new Map<string, RoomAllocRecord>();
  for (const doc of sectionRoomDocs) {
    const key = sectionRoomKey(doc.semesterId, doc.sectionId);
    const room = roomById.get(doc.roomId);
    if (room && room.roomType === 'CLASS') {
      configuredHomeRooms.set(key, room);
    } else {
      configuredHomeRooms.set(
        key,
        room ?? {
          _id: doc.roomId,
          roomNumber: doc.roomNumber || doc.roomId,
          roomType: 'CLASS',
          building: doc.building,
          capacity: doc.capacity ?? 0,
          isActive: false,
        },
      );
    }
  }

  // Safety net for a fresh database: derive a deterministic mapping for the
  // pairs in this generation without writing anything. Configured rooms are
  // reserved and configured pairs are skipped, so a default never collides
  // with an override or consumes a room the override needs.
  const configuredKeys = new Set(
    sectionRoomDocs.map((doc) => sectionRoomKey(doc.semesterId, doc.sectionId)),
  );
  const defaultPairs = collectSectionRoomPairs(rows).filter(
    (pair) => !configuredKeys.has(sectionRoomKey(pair.semesterId, pair.sectionId)),
  );
  const defaultHomeRooms = new Map<string, RoomAllocRecord>();
  for (const [key, room] of buildDefaultSectionRoomMapping(rooms, defaultPairs, {
    excludeRoomIds: sectionRoomDocs.map((doc) => doc.roomId),
  })) {
    defaultHomeRooms.set(key, room);
  }

  const homeRoomFor = (row: AllocationInputRow): RoomAllocRecord | null => {
    if (row.sectionIds.length !== 1 || !row.semesterId) return null;
    const key = sectionRoomKey(row.semesterId, row.sectionIds[0]);
    return configuredHomeRooms.get(key) ?? defaultHomeRooms.get(key) ?? null;
  };

  // Laboratories are shared by every lab course (M106–M109). The allocator
  // prefers the same free lab for all weekly sessions of a course and falls
  // back to another free lab when it is occupied — no room is owned by a
  // department, faculty or unit.
  const result = allocateRooms(rows, {
    rooms,
    requiredCapacity: (row) => cohortOf(row.semesterId ?? null, row.sectionIds),
    homeRoomFor,
  });

  let labRows = 0;
  let classRows = 0;
  let theatreRows = 0;
  let homeRoomRows = 0;
  let fallbackClassRows = 0;
  let capacityUnknownRows = 0;
  let assigned = 0;
  for (const row of result.rows) {
    if (row.roomId) {
      assigned++;
      if (row.roomType === 'LAB') labRows++;
      else if (row.roomType === 'THEATRE') theatreRows++;
      else {
        classRows++;
        if (row.sectionIds.length === 1 && homeRoomFor(row)) homeRoomRows++;
        else fallbackClassRows++;
      }
    }
    if (row.capacityStatus === 'UNKNOWN' && row.scheduleType === 'COURSE') capacityUnknownRows++;
  }

  let missingHomeRoomRows = 0;
  for (const row of result.rows) {
    if (
      row.scheduleType === 'COURSE' &&
      row.meetingType !== 'LAB' &&
      row.sectionIds.length === 1 &&
      !homeRoomFor(row)
    ) {
      missingHomeRoomRows++;
    }
  }

  const report: RoomAllocationReport = {
    assigned,
    unallocated: result.issues.length,
    labRows,
    classRows,
    theatreRows,
    homeRoomRows,
    fallbackClassRows,
    missingHomeRoomRows,
    capacityUnknownRows,
    issues: result.issues,
  };
  return { ...result, report };
}
