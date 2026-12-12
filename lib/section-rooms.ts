// =============================================================================
// lib/section-rooms.ts
//
// Section home rooms — one exclusive classroom per (semester, section).
//
// The university's allocation policy (confirmed by the user) is:
//   A. A non-combined LECTURE for section A must be taught in section A's own
//      classroom for that semester. Example: if Semester 8 / Section A is
//      M208, every non-combined Semester 8 / Section A lecture is in M208.
//   B. A combined class (A+B, A+B+C, A+B+CT, …) is one physical session and
//      must use ONE theatre (T101/T102). Every member section sees the same
//      theatre for that combined course.
//   C. A LAB course uses one of the four laboratories (M106–M109), never a
//      classroom/theatre. Any lab course may use any of the four labs; the
//      same free lab is preferred for every weekly session of a course.
//
// This module is deliberately pure: no `server-only`, no DB imports. The
// allocator, the HTTP route and the seed script all share the same vocabulary.
// =============================================================================

export type SectionRoomType = 'CLASS' | 'LAB' | 'PRACTICAL_LAB' | 'LANGUAGE_LAB' | 'THEATRE';
export type SectionRoomBuilding = 'MAIN' | 'NEW';

/** Collection name (kept here so the route, service and seed script agree). */
export const SECTION_ROOMS_COLLECTION = 'sectionRooms';

/** Minimal room shape needed to build a home-room map. */
export interface SectionRoomRoom {
  _id: string;
  roomNumber: string;
  roomType: SectionRoomType;
  building: SectionRoomBuilding;
  capacity: number;
  isActive?: boolean;
}

/** A (semester, section) pair that needs a home room. */
export interface SectionRoomPair {
  semesterId: string;
  semesterNo: number;
  sectionId: string;
  sectionName: string;
}

/** Mongo document shape for `sectionRooms`. */
export interface SectionRoomRow extends SectionRoomPair {
  _id: string;
  roomId: string;
  roomNumber: string;
  building: SectionRoomBuilding;
  capacity: number;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

/** Where a resolved home room came from. */
export type SectionRoomSource = 'CONFIGURED' | 'DEFAULT' | 'MISSING';

/** Client DTO (see components/shared/api.ts). */
export interface SectionRoomRecord {
  semesterId: string;
  semesterNo: number;
  sectionId: string;
  sectionName: string;
  roomId: string | null;
  roomNumber: string | null;
  building: SectionRoomBuilding;
  capacity: number | null;
  source: SectionRoomSource;
}

export interface SectionRoomUpdate {
  semesterId: string;
  sectionId: string;
  roomId: string;
}

/** A, B, C, CT order; unknown sections sort after the known ones. */
const SECTION_ORDER: Record<string, number> = { A: 0, B: 1, C: 2, CT: 3 };

export function sectionOrder(sectionName: string): number {
  return SECTION_ORDER[sectionName.trim().toUpperCase()] ?? 99;
}

export function sectionRoomKey(semesterId: string, sectionId: string): string {
  return `${semesterId}|${sectionId}`;
}

export function sectionRoomId(semesterId: string, sectionId: string): string {
  return `section-room-${semesterId}-${sectionId}`;
}

/** Natural room-number ordering: M101, M102, …, M201, …, M304. */
export function naturalRoomCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

/** Semesters 1–4 use the New Building; 5–8 use the Main Building. */
export function buildingForSemesterNo(
  semesterNo: number | null | undefined,
): SectionRoomBuilding {
  return (semesterNo ?? 0) <= 4 ? 'NEW' : 'MAIN';
}

/** Section name from a section id: `section-CT` → `CT`. */
export function sectionNameFromId(sectionId: string): string {
  const withoutPrefix = sectionId.startsWith('section-')
    ? sectionId.slice('section-'.length)
    : sectionId;
  return withoutPrefix.trim().toUpperCase();
}

/** Semester number from a semester id: `semester-8` → 8. */
export function semesterNoFromId(semesterId: string): number | null {
  const match = /(\d+)\s*$/.exec(semesterId);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function dedupePairs(pairs: SectionRoomPair[]): SectionRoomPair[] {
  const seen = new Set<string>();
  const out: SectionRoomPair[] = [];
  for (const pair of pairs) {
    const key = sectionRoomKey(pair.semesterId, pair.sectionId);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(pair);
  }
  return out;
}

/** Deterministic (semester, section) ordering used by every caller. */
export function orderSectionRoomPairs(pairs: SectionRoomPair[]): SectionRoomPair[] {
  return dedupePairs(pairs).sort(
    (a, b) =>
      a.semesterNo - b.semesterNo ||
      sectionOrder(a.sectionName) - sectionOrder(b.sectionName) ||
      a.sectionId.localeCompare(b.sectionId),
  );
}

export interface DefaultSectionRoomOptions {
  /**
   * Room ids that are already reserved by explicit configuration. They are
   * skipped so a default mapping never collides with an admin override.
   */
  excludeRoomIds?: Iterable<string>;
}

/**
 * Deterministic default mapping used when the `sectionRooms` collection has
 * not been seeded yet (or a new pair appears).
 *
 * Only active CLASS rooms are considered, and each room is used at most once
 * within its building. Rooms are handed out in natural room-number order to
 * pairs ordered by (semester number, section A/B/C/CT). This makes the home
 * room stable for a given room inventory and section list.
 */
export function buildDefaultSectionRoomMapping(
  rooms: SectionRoomRoom[],
  pairs: SectionRoomPair[],
  options: DefaultSectionRoomOptions = {},
): Map<string, SectionRoomRoom> {
  const excluded = new Set(options.excludeRoomIds ?? []);
  const byBuilding = new Map<SectionRoomBuilding, SectionRoomRoom[]>();
  const classRooms = rooms
    .filter((room) => room.isActive !== false && room.roomType === 'CLASS')
    .sort((a, b) => naturalRoomCompare(a.roomNumber, b.roomNumber));
  for (const room of classRooms) {
    const list = byBuilding.get(room.building) ?? [];
    list.push(room);
    byBuilding.set(room.building, list);
  }

  const ordered = orderSectionRoomPairs(pairs);

  const usedByBuilding = new Map<SectionRoomBuilding, Set<string>>();
  const mapping = new Map<string, SectionRoomRoom>();
  for (const pair of ordered) {
    const building = buildingForSemesterNo(pair.semesterNo);
    const candidates = byBuilding.get(building) ?? [];
    const used = usedByBuilding.get(building) ?? new Set<string>();
    const room = candidates.find(
      (candidate) => !used.has(candidate._id) && !excluded.has(candidate._id),
    );
    if (!room) continue; // no exclusive room left — caller reports it
    used.add(room._id);
    usedByBuilding.set(building, used);
    mapping.set(sectionRoomKey(pair.semesterId, pair.sectionId), room);
  }
  return mapping;
}

export interface ResolvedSectionRoom {
  pair: SectionRoomPair;
  room: SectionRoomRoom | null;
  source: SectionRoomSource;
}

/**
 * Merge explicit `sectionRooms` configuration with the deterministic default
 * mapping. Explicit configuration always wins; defaults never reuse a room
 * that is already reserved by an override.
 */
export function resolveSectionRoomAssignments(
  rooms: SectionRoomRoom[],
  pairs: SectionRoomPair[],
  configuredRoomIdByKey: ReadonlyMap<string, string>,
): ResolvedSectionRoom[] {
  const ordered = orderSectionRoomPairs(pairs);
  const roomById = new Map(rooms.map((room) => [room._id, room]));
  const reserved = new Set(configuredRoomIdByKey.values());
  const unconfigured = ordered.filter(
    (pair) => !configuredRoomIdByKey.has(sectionRoomKey(pair.semesterId, pair.sectionId)),
  );
  const defaults = buildDefaultSectionRoomMapping(rooms, unconfigured, {
    excludeRoomIds: reserved,
  });

  return ordered.map((pair) => {
    const key = sectionRoomKey(pair.semesterId, pair.sectionId);
    const configuredRoomId = configuredRoomIdByKey.get(key);
    if (configuredRoomId) {
      const room = roomById.get(configuredRoomId) ?? null;
      // A configured room that no longer exists is reported as MISSING so the
      // admin UI and the seed script surface it instead of claiming a valid
      // mapping. The pair is still excluded from defaults: generation must not
      // silently move the section to another room.
      return {
        pair,
        room,
        source: room ? ('CONFIGURED' as const) : ('MISSING' as const),
      };
    }
    const room = defaults.get(key) ?? null;
    return {
      pair,
      room,
      source: room ? ('DEFAULT' as const) : ('MISSING' as const),
    };
  });
}

export function sectionRoomToRecord(
  row: SectionRoomRow,
  currentRoom?: SectionRoomRoom | null,
): SectionRoomRecord {
  return {
    semesterId: row.semesterId,
    semesterNo: row.semesterNo,
    sectionId: row.sectionId,
    sectionName: row.sectionName,
    roomId: row.roomId,
    roomNumber: currentRoom?.roomNumber ?? row.roomNumber,
    building: currentRoom?.building ?? row.building,
    capacity: currentRoom?.capacity ?? row.capacity,
    source: 'CONFIGURED',
  };
}

export type SectionRoomUpdateValidation =
  | { ok: true; value: SectionRoomUpdate }
  | { ok: false; message: string };

/** Validate the body of `PUT /api/section-rooms`. */
export function parseSectionRoomUpdate(body: unknown): SectionRoomUpdateValidation {
  if (!body || typeof body !== 'object') return { ok: false, message: 'Invalid request body' };
  const raw = body as Record<string, unknown>;
  const semesterId = typeof raw.semesterId === 'string' ? raw.semesterId.trim() : '';
  const sectionId = typeof raw.sectionId === 'string' ? raw.sectionId.trim() : '';
  const roomId = typeof raw.roomId === 'string' ? raw.roomId.trim() : '';
  if (!semesterId) return { ok: false, message: 'semesterId is required' };
  if (!sectionId) return { ok: false, message: 'sectionId is required' };
  if (!roomId) return { ok: false, message: 'roomId is required' };
  return { ok: true, value: { semesterId, sectionId, roomId } };
}
