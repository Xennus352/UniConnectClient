// Room domain — the `rooms` collection (classrooms and labs).
//
// Rooms did not exist in the old Spring Boot schema: `class_schedules` had no
// room reference at all and "capacity" there meant free periods, not seats.
// This module is the single source of truth for the room vocabulary, the Mongo
// document shape, input validation and the DTO the client consumes.
//
// Deliberately free of `server-only` so route handlers *and* client components
// can import the constants.
import type { RoomRecord } from '@/components/shared/api';

/**
 * Room kinds. A LECTURE session belongs in a CLASS room, a LAB session in a
 * LAB room, and a combined class may use a THEATRE.
 */
export const ROOM_TYPES = ['CLASS', 'LAB', 'PRACTICAL_LAB', 'LANGUAGE_LAB', 'THEATRE'] as const;
export type RoomType = (typeof ROOM_TYPES)[number];

/** Campus buildings. */
export const BUILDINGS = ['MAIN', 'NEW'] as const;
export type Building = (typeof BUILDINGS)[number];

export const ROOM_TYPE_LABEL: Record<RoomType, string> = {
  CLASS: 'Classroom',
  LAB: 'Laboratory',
  PRACTICAL_LAB: 'Practical Lab',
  LANGUAGE_LAB: 'Language Lab',
  THEATRE: 'Theatre',
};

export const BUILDING_LABEL: Record<Building, string> = {
  MAIN: 'Main Building',
  NEW: 'New Building',
};

/**
 * Seat count per room type. Capacity is a pure function of the room type:
 *   CLASS         = 60 seats
 *   LAB           = 50 seats (also the hard laboratory maximum)
 *   PRACTICAL_LAB = 50 seats
 *   LANGUAGE_LAB  = 50 seats
 *   THEATRE       = 120 seats (large combined classes)
 */
export const ROOM_CAPACITY_BY_TYPE: Record<RoomType, number> = {
  CLASS: 60,
  LAB: 50,
  PRACTICAL_LAB: 50,
  LANGUAGE_LAB: 50,
  THEATRE: 120,
};

/** The seat count a room of this type must have. */
export function capacityForType(roomType: RoomType): number {
  return ROOM_CAPACITY_BY_TYPE[roomType];
}

/** Seat-count bounds (keeps obviously bogus input out of the timetable solver). */
export const MIN_CAPACITY = 1;
export const MAX_CAPACITY = 1000;

/**
 * Floors are derived from the room number — never stored:
 *   1xx = Ground floor, 2xx = Second floor, 3xx = Third floor.
 */
export const FLOORS = ['GROUND', 'SECOND', 'THIRD'] as const;
export type Floor = (typeof FLOORS)[number];

export const FLOOR_LABEL: Record<Floor, string> = {
  GROUND: 'Ground floor',
  SECOND: 'Second floor',
  THIRD: 'Third floor',
};

/**
 * Derive the floor from a room number. The first digit of the numeric block
 * identifies the floor: M101 -> Ground, M204 -> Second, N305 -> Third.
 * Returns null when the number carries no usable floor digit.
 */
export function floorFromRoomNumber(roomNumber: string): Floor | null {
  const match = roomNumber.match(/\d/);
  if (!match) return null;
  switch (match[0]) {
    case '1':
      return 'GROUND';
    case '2':
      return 'SECOND';
    case '3':
      return 'THIRD';
    default:
      return null;
  }
}

/** Mongo document shape for `rooms` (see COL.rooms). */
export interface RoomRow {
  _id: string;
  roomNumber: string;
  roomType: RoomType;
  building: Building;
  capacity: number;
  /** false = structurally present but not schedulable (kept for history). */
  isActive?: boolean;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export interface RoomInput {
  roomNumber: string;
  roomType: RoomType;
  building: Building;
  capacity: number;
  isActive: boolean;
}

export function isRoomType(value: unknown): value is RoomType {
  return typeof value === 'string' && (ROOM_TYPES as readonly string[]).includes(value);
}

export function isBuilding(value: unknown): value is Building {
  return typeof value === 'string' && (BUILDINGS as readonly string[]).includes(value);
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

/** RoomRecord DTO — see components/shared/api.ts. */
export function roomToDto(row: RoomRow): RoomRecord {
  return {
    roomId: row._id,
    roomNumber: row.roomNumber,
    roomType: row.roomType,
    building: row.building,
    capacity: row.capacity,
    isActive: row.isActive !== false,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

export type RoomValidation =
  | { ok: true; value: Partial<RoomInput> }
  | { ok: false; message: string };

/**
 * Validate a room payload. Used by both POST (full object) and PUT (partial):
 * only the fields present in the body are validated and returned, so callers can
 * merge the result onto the stored document.
 */
export function parseRoomInput(body: unknown): RoomValidation {
  if (!body || typeof body !== 'object') return { ok: false, message: 'Invalid request body' };
  const raw = body as Record<string, unknown>;
  const value: Partial<RoomInput> = {};

  if ('roomNumber' in raw) {
    const roomNumber = typeof raw.roomNumber === 'string' ? raw.roomNumber.trim() : '';
    if (!roomNumber) return { ok: false, message: 'Room number is required' };
    if (roomNumber.length > 30) return { ok: false, message: 'Room number is too long' };
    value.roomNumber = roomNumber;
  }

  if ('roomType' in raw) {
    const roomType = typeof raw.roomType === 'string' ? raw.roomType.trim().toUpperCase() : '';
    if (!isRoomType(roomType)) {
      return { ok: false, message: `Room type must be one of: ${ROOM_TYPES.join(', ')}` };
    }
    value.roomType = roomType;
  }

  if ('building' in raw) {
    const building = typeof raw.building === 'string' ? raw.building.trim().toUpperCase() : '';
    if (!isBuilding(building)) {
      return { ok: false, message: `Building must be one of: ${BUILDINGS.join(', ')}` };
    }
    value.building = building;
  }

  if ('capacity' in raw) {
    const capacity = typeof raw.capacity === 'number' ? raw.capacity : Number(raw.capacity);
    if (!Number.isInteger(capacity) || capacity < MIN_CAPACITY || capacity > MAX_CAPACITY) {
      return { ok: false, message: `Capacity must be a whole number between ${MIN_CAPACITY} and ${MAX_CAPACITY}` };
    }
    value.capacity = capacity;
  }

  if ('isActive' in raw) {
    if (typeof raw.isActive !== 'boolean') return { ok: false, message: 'isActive must be a boolean' };
    value.isActive = raw.isActive;
  }

  if (Object.keys(value).length === 0) return { ok: false, message: 'No room fields to update' };
  return { ok: true, value };
}

/** Human label used in grids: "M101 (Main Building)". */
export function roomLabel(row: Pick<RoomRow, 'roomNumber' | 'building'>): string {
  const building = BUILDING_LABEL[row.building] ?? row.building;
  return `${row.roomNumber} (${building})`;
}
