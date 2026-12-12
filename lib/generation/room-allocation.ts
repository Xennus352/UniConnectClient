// =============================================================================
// lib/generation/room-allocation.ts
//
// Deterministic post-solver room allocator. Pure module: no database imports.
// Consumed by the generation worker (via the optional `allocateRooms` hook)
// after the solver has produced valid time placements and before rows are
// hashed/persisted, so every persisted classSchedules row carries actual room
// identity.
//
// Policy (confirmed by the university):
//   A. NON-COMBINED LECTURE — the section's own home classroom for that
//      semester. Section A must be taught in section A's room (for example,
//      Semester 8 / Section A → M208). The mapping lives in `sectionRooms`;
//      `homeRoomFor` is supplied by the DB glue.
//   B. COMBINED CLASS (A+B, A+B+C, A+B+CT, …) — always a THEATRE (T101/T102).
//      A combined session is one physical row and therefore one room shared by
//      every member section. The same theatre is preferred for every weekly
//      session of the same combined course.
//   C. LAB — always a LAB room (M106–M109). Every lab course may use any of
//      the four labs: the same laboratory is preferred for every weekly
//      session of a course, and the allocator falls back to another free lab
//      when the preferred one is occupied.
//   D. Capacity — the sum of the cohort sizes of the sections sharing the
//      delivery. Unknown membership stays UNKNOWN; a headcount is never
//      invented.
//   E. Determinism — stable sort by allocation priority, group key, day,
//      period, course, sections. Allocating twice yields identical output.
//   F. Exactly one room per session. No room may host two sessions at the
//      same (dayOfWeek, period range).
// =============================================================================

import { buildingForSemesterNo } from '../section-rooms.ts';

export type RoomType = 'CLASS' | 'LAB' | 'PRACTICAL_LAB' | 'LANGUAGE_LAB' | 'THEATRE';
export type RoomBuilding = 'MAIN' | 'NEW';

export interface RoomAllocRecord {
  _id: string;
  roomNumber: string;
  roomType: RoomType;
  building: RoomBuilding;
  capacity: number;
  isActive?: boolean;
}

export const CLASSROOM_MAX_CAPACITY = 60;
export const LAB_MAX_CAPACITY = 50;
export const THEATRE_CAPACITY = 120;

/** Floor from room number: 1xx → 0 (ground), 2xx → 2, 3xx → 3 (supports M101, MB-101, N201, NB-201, T101). */
export function floorOfRoomNumber(roomNumber: string): number | null {
  const match = /^(?:[A-Za-z]+-?)?(\d{3})$/.exec(roomNumber.trim());
  if (!match) return null;
  const first = Number(match[1][0]);
  if (first === 1) return 0;
  if (first === 2) return 2;
  if (first === 3) return 3;
  return null;
}

export function buildingForSemester(semesterNo: number | null | undefined): RoomBuilding {
  return buildingForSemesterNo(semesterNo);
}

export type CapacityStatus = 'KNOWN' | 'UNKNOWN';

export interface AllocationInputRow {
  scheduleType: string;
  meetingType?: 'LECTURE' | 'LAB' | 'PRACTICAL' | 'LISTENING' | 'TUTORIAL' | null;
  dayOfWeek: number;
  startPeriodNo: number;
  endPeriodNo: number;
  courseCode: string;
  semesterId?: string | null;
  semesterNo?: number | null;
  sectionIds: string[];
  teachingAssignmentId?: string | null;
  teachingGroupId?: string | null;
  /**
   * Elective block this row belongs to, or null/absent for required and
   * combined courses.
   *
   * The solver deliberately schedules all alternatives of one elective block
   * in the SAME weekly window, because a student takes exactly one of them.
   * The alternatives are therefore mutually exclusive: they never run at the
   * same time and may share one physical room. Rows without an elective group
   * are ordinary, mutually exclusive deliveries and need a room of their own.
   */
  electiveGroup?: string | null;
}

export interface RoomAssignment {
  roomId: string;
  roomNumber: string;
  roomType: RoomType;
  building: RoomBuilding;
  roomFloor: number | null;
  roomCapacity: number;
  cohortSize: number | null;
  capacityStatus: CapacityStatus;
}

export interface RoomAllocationIssue {
  rowIndex: number;
  courseCode: string;
  reason: string;
}

export interface RoomAllocationResult<T extends AllocationInputRow> {
  rows: (T & Partial<RoomAssignment & { roomId: string | null }>)[];
  issues: RoomAllocationIssue[];
  /** Room-id → slot keys consumed by this generation (for double-book checks). */
  occupancy: Map<string, Set<string>>;
}

/** Candidate room ids consumed check (also used by the validator). */
export function slotKey(dayOfWeek: number, periodNo: number): string {
  return `${dayOfWeek}:${periodNo}`;
}

function isLabRow(row: AllocationInputRow): boolean {
  return row.meetingType === 'LAB';
}

/** A combined class is any non-lab row shared by two or more sections. */
function isCombinedLecture(row: AllocationInputRow): boolean {
  return !isLabRow(row) && row.sectionIds.length >= 2;
}

/**
 * Rows that belong to the same physical delivery are kept together in the
 * allocation order so a preferred theatre/lab can be chosen once and reused
 * for every weekly session.
 */
function allocationGroupKey(row: AllocationInputRow): string {
  if (isLabRow(row)) return `LAB|${row.courseCode}|${row.semesterId ?? ''}`;
  if (isCombinedLecture(row)) {
    const sections = [...row.sectionIds].sort().join('+');
    return `THEATRE|${
      row.teachingGroupId ?? `${row.courseCode}|${row.semesterId ?? ''}|${sections}`
    }`;
  }
  return `LECTURE|${row.semesterId ?? ''}|${row.sectionIds[0] ?? ''}|${row.courseCode}`;
}

function allocationPriority(row: AllocationInputRow): number {
  if (isLabRow(row)) return 1;
  if (isCombinedLecture(row)) return 0;
  return 2;
}

/** Deterministic order of allocation work. */
function rowSortKey(row: AllocationInputRow): string {
  return [
    String(allocationPriority(row)),
    allocationGroupKey(row),
    String(row.dayOfWeek).padStart(2, '0'),
    String(row.startPeriodNo).padStart(2, '0'),
    row.courseCode,
    [...row.sectionIds].sort().join('+'),
    row.teachingGroupId ?? row.teachingAssignmentId ?? '',
  ].join('|');
}

function periodRange(row: AllocationInputRow): number[] {
  const out: number[] = [];
  for (let p = row.startPeriodNo; p <= row.endPeriodNo; p++) out.push(p);
  return out;
}

function isAllocatable(row: AllocationInputRow): boolean {
  return row.scheduleType === 'COURSE';
}

function periodLabel(row: AllocationInputRow): string {
  return `day ${row.dayOfWeek}, P${row.startPeriodNo}-P${row.endPeriodNo}`;
}

/** Occupant key for a row that is not part of an elective alternative block. */
const NON_ALTERNATIVE = '';

/**
 * The alternative key of a row.
 *
 * Two rows with the same key are alternatives of ONE elective block in ONE
 * window. A student attends exactly one of them, so they are mutually
 * exclusive and may share a physical room. Rows without an elective group get
 * the NON_ALTERNATIVE sentinel and only fit an empty slot.
 */
function alternativeKey(row: AllocationInputRow): string {
  // LAB sessions — including elective labs — must always receive their own
  // distinct physical laboratory room and never share a lab at the same period.
  if (isLabRow(row)) return NON_ALTERNATIVE;
  if (!row.electiveGroup) return NON_ALTERNATIVE;
  // Key by electiveGroup + dayOfWeek so nested 1p elective lectures (e.g.
  // CS-4115 2x1p at P1-P1) share the section home room with their 2p elective
  // block peers (e.g. CST-4137 2x2p at P1-P2) on the overlapping period.
  return `${row.electiveGroup}|${row.dayOfWeek}`;
}

/**
 * Grouping key for a section's weekly LAB sessions of one course.
 * Every weekly session of the same (semester, section(s), course) lab must
 * stay in the exact same physical laboratory room — never split across
 * M106–M109 between sessions.
 */
function labGroupKey(row: AllocationInputRow): string {
  return [
    row.semesterId ?? '',
    [...row.sectionIds].sort().join('+'),
    row.courseCode,
  ].join('|');
}

/**
 * Room occupancy: room id → period slot → the alternative keys of the
 * sessions holding that slot.
 */
/** One row that occupies a room slot. */
interface RoomOccupant {
  /** The alternative key of the occupying row (see `alternativeKey`). */
  alternative: string;
  rowIndex: number;
  courseCode: string;
  sectionIds: string[];
}

/**
 * Room occupancy: room id → period slot → the rows holding that slot.
 */
type SlotOccupancy = Map<string, Map<string, RoomOccupant[]>>;

/**
 * Can the row occupy the room in the given periods?
 *
 * Returns the blocking occupant as well, so the failure message can name the
 * row that caused the conflict instead of pointing at a guess.
 */
function checkRoomFree(
  room: RoomAllocRecord,
  periods: string[],
  occupancy: SlotOccupancy,
  alternative: string,
): { free: boolean; blocker: RoomOccupant | null } {
  const used = occupancy.get(room._id);
  if (!used) return { free: true, blocker: null };
  for (const period of periods) {
    const occupants = used.get(period);
    if (!occupants || occupants.length === 0) continue;
    // An ordinary delivery only fits an empty slot.
    if (alternative === NON_ALTERNATIVE) return { free: false, blocker: occupants[0] };
    // An elective alternative fits only when EVERY occupant is an alternative
    // of the same block in the same window (i.e. mutually exclusive).
    for (const occupant of occupants) {
      if (occupant.alternative !== alternative) return { free: false, blocker: occupant };
    }
  }
  return { free: true, blocker: null };
}

function isRoomFree(
  room: RoomAllocRecord,
  periods: string[],
  occupancy: SlotOccupancy,
  alternative: string,
): boolean {
  return checkRoomFree(room, periods, occupancy, alternative).free;
}

function pickFreeRoom(
  candidates: RoomAllocRecord[],
  preferred: RoomAllocRecord | null,
  periods: string[],
  occupancy: SlotOccupancy,
  alternative: string,
): RoomAllocRecord | null {
  if (preferred) {
    const match = candidates.find((room) => room._id === preferred._id);
    if (match && isRoomFree(match, periods, occupancy, alternative)) return match;
  }
  return candidates.find((room) => isRoomFree(room, periods, occupancy, alternative)) ?? null;
}

/**
 * Explain why the section's home room is not usable.
 *
 * The hint depends on WHO holds the room: a different section means the
 * section-room mapping really is at fault, while the same section means the
 * timetable double-books that cohort.
 */
function homeRoomConflictMessage(
  room: RoomAllocRecord,
  row: AllocationInputRow,
  label: string,
  blocker: RoomOccupant | null,
): string {
  if (!blocker) {
    return `home room ${room.roomNumber} is already occupied at ${label}`;
  }
  const who = `${blocker.courseCode} (sections ${blocker.sectionIds.join('+')})`;
  const sameSection = blocker.sectionIds.some((id) => row.sectionIds.includes(id));
  if (sameSection) {
    return (
      `home room ${room.roomNumber} is already occupied at ${label} by ${who}, ` +
      'which belongs to the same section — the timetable double-books this cohort'
    );
  }
  return (
    `home room ${room.roomNumber} is already occupied at ${label} by ${who} — ` +
    'two sections are mapped to this room; check the section-room mapping'
  );
}

function roomListLabel(rooms: RoomAllocRecord[]): string {
  return rooms.length
    ? rooms.map((room) => `${room.roomNumber}(${room.capacity})`).join(', ')
    : 'none';
}

export interface AllocationOptions {
  rooms: RoomAllocRecord[];
  /**
   * Cohort lookup per (semesterId, sectionIds). Return null to mark the row's
   * capacity UNKNOWN instead of inventing a headcount.
   */
  requiredCapacity: (row: AllocationInputRow) => number | null;
  /**
   * Fixed home classroom for a single-section lecture. Return null when the
   * section has no configured home room; the allocator then falls back to the
   * ordinary building/capacity search.
   */
  homeRoomFor?: (row: AllocationInputRow) => RoomAllocRecord | null;
}

export function allocateRooms<T extends AllocationInputRow>(
  inputRows: T[],
  options: AllocationOptions,
): RoomAllocationResult<T> {
  const activeRooms = options.rooms.filter((r) => r.isActive !== false);
  const activeById = new Map(activeRooms.map((room) => [room._id, room]));
  const byType = new Map<RoomType, RoomAllocRecord[]>();
  for (const room of activeRooms) {
    const list = byType.get(room.roomType) ?? [];
    list.push(room);
    byType.set(room.roomType, list);
  }
  for (const [, list] of byType) {
    list.sort((a, b) => a.capacity - b.capacity || a._id.localeCompare(b._id));
  }

  const occupancy: SlotOccupancy = new Map();
  const issues: RoomAllocationIssue[] = [];

  // Preferred rooms keep a combined course in one theatre across its weekly
  // sessions. A preferred theatre is only a preference: if it is occupied at a
  // particular time, the allocator falls back to another suitable theatre.
  const preferredTheatreByGroup = new Map<string, RoomAllocRecord>();

  const indexed = inputRows.map((row, index) => ({
    row,
    index,
    key: rowSortKey(row),
  }));
  indexed.sort((a, b) => a.key.localeCompare(b.key));

  const assignmentByIndex = new Map<number, RoomAssignment>();

  // -------------------------------------------------------------------------
  // Phase 1: LAB allocation (grouped by semester + section(s) + courseCode)
  //
  // Every weekly LAB session of a given (semester, section, course) — whether
  // required or elective — MUST stay in the exact same laboratory room across
  // all of its weekly sessions (never split across M106–M109), and no two LAB
  // sessions may share a lab room at the same (day, period).
  // -------------------------------------------------------------------------
  interface LabGroupEntry {
    key: string;
    items: Array<{ row: T; index: number; periods: string[]; required: number | null }>;
    allPeriods: Set<string>;
    maxRequired: number | null;
    eligibleLabs: RoomAllocRecord[];
    conflicts: number[];
  }

  const allLabs = byType.get('LAB') ?? [];
  const labGroupMap = new Map<string, Array<{ row: T; index: number; periods: string[]; required: number | null }>>();
  for (const { row, index } of indexed) {
    if (!isAllocatable(row) || !isLabRow(row)) continue;
    const gKey = labGroupKey(row);
    const list = labGroupMap.get(gKey) ?? [];
    list.push({
      row,
      index,
      periods: periodRange(row).map((p) => slotKey(row.dayOfWeek, p)),
      required: options.requiredCapacity(row),
    });
    labGroupMap.set(gKey, list);
  }

  const feasibleLabGroups: LabGroupEntry[] = [];
  for (const [key, items] of labGroupMap) {
    let maxRequired: number | null = null;
    const allPeriods = new Set<string>();
    for (const item of items) {
      if (item.required !== null) {
        maxRequired = maxRequired === null ? item.required : Math.max(maxRequired, item.required);
      }
      for (const p of item.periods) allPeriods.add(p);
    }
    const eligibleLabs = allLabs.filter(
      (room) => maxRequired === null || room.capacity >= maxRequired,
    );
    if (eligibleLabs.length === 0) {
      for (const item of items) {
        const label = periodLabel(item.row);
        const reason = allLabs.length
          ? `no LAB room has capacity >= ${maxRequired} students at ${label} (labs: ${roomListLabel(allLabs)})`
          : `no active LAB room exists at ${label}`;
        issues.push({ rowIndex: item.index, courseCode: item.row.courseCode, reason });
      }
      continue;
    }
    feasibleLabGroups.push({
      key,
      items,
      allPeriods,
      maxRequired,
      eligibleLabs,
      conflicts: [],
    });
  }

  // Build conflict graph between lab groups (groups sharing any (day, period)).
  for (let i = 0; i < feasibleLabGroups.length; i++) {
    for (let j = i + 1; j < feasibleLabGroups.length; j++) {
      let overlaps = false;
      for (const p of feasibleLabGroups[i].allPeriods) {
        if (feasibleLabGroups[j].allPeriods.has(p)) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) {
        feasibleLabGroups[i].conflicts.push(j);
        feasibleLabGroups[j].conflicts.push(i);
      }
    }
  }

  // Order groups deterministically: most conflicting neighbors first, then
  // most weekly period slots, then lexical key.
  const labOrder = feasibleLabGroups
    .map((_, idx) => idx)
    .sort(
      (a, b) =>
        feasibleLabGroups[b].conflicts.length - feasibleLabGroups[a].conflicts.length ||
        feasibleLabGroups[b].allPeriods.size - feasibleLabGroups[a].allPeriods.size ||
        feasibleLabGroups[a].key.localeCompare(feasibleLabGroups[b].key),
    );

  // Backtracking solver to find a single consistent LAB room per lab group.
  const assignedLabRoom: Array<RoomAllocRecord | null> = new Array(feasibleLabGroups.length).fill(null);
  let bestAssignment: Array<RoomAllocRecord | null> = new Array(feasibleLabGroups.length).fill(null);
  let bestAssignedCount = 0;
  let searchNodes = 0;
  const MAX_LAB_SEARCH_NODES = 20_000;

  const canUseLabForGroup = (groupIdx: number, roomId: string): boolean => {
    for (const neighborIdx of feasibleLabGroups[groupIdx].conflicts) {
      if (assignedLabRoom[neighborIdx]?._id === roomId) return false;
    }
    return true;
  };

  const solveLabs = (pos: number, count: number): boolean => {
    if (count > bestAssignedCount) {
      bestAssignedCount = count;
      bestAssignment = assignedLabRoom.slice();
    }
    if (pos >= labOrder.length) return true;
    if (++searchNodes > MAX_LAB_SEARCH_NODES) return false;

    const groupIdx = labOrder[pos];
    const group = feasibleLabGroups[groupIdx];
    for (const room of group.eligibleLabs) {
      if (!canUseLabForGroup(groupIdx, room._id)) continue;
      assignedLabRoom[groupIdx] = room;
      if (solveLabs(pos + 1, count + 1)) return true;
      assignedLabRoom[groupIdx] = null;
    }
    return false;
  };

  const fullLabSolution = solveLabs(0, 0);
  const finalLabAssignment = fullLabSolution ? assignedLabRoom : bestAssignment;

  // If full backtracking failed (e.g. > 4 concurrent labs), greedily assign
  // any remaining unplaced groups that still have a single completely free lab.
  if (!fullLabSolution) {
    for (const groupIdx of labOrder) {
      if (finalLabAssignment[groupIdx]) continue;
      const group = feasibleLabGroups[groupIdx];
      const freeRoom =
        group.eligibleLabs.find((room) =>
          group.conflicts.every((n) => finalLabAssignment[n]?._id !== room._id),
        ) ?? null;
      if (freeRoom) {
        finalLabAssignment[groupIdx] = freeRoom;
      }
    }
  }

  for (let gIdx = 0; gIdx < feasibleLabGroups.length; gIdx++) {
    const group = feasibleLabGroups[gIdx];
    const chosen = finalLabAssignment[gIdx];
    if (!chosen) {
      for (const item of group.items) {
        const label = periodLabel(item.row);
        issues.push({
          rowIndex: item.index,
          courseCode: item.row.courseCode,
          reason: `all ${group.eligibleLabs.length} suitable LAB room(s) are occupied across weekly sessions of ${item.row.courseCode} at ${label} (${roomListLabel(group.eligibleLabs)})`,
        });
      }
      continue;
    }
    const used = occupancy.get(chosen._id) ?? new Map<string, RoomOccupant[]>();
    for (const item of group.items) {
      for (const period of item.periods) {
        const occupants = used.get(period) ?? [];
        occupants.push({
          alternative: NON_ALTERNATIVE,
          rowIndex: item.index,
          courseCode: item.row.courseCode,
          sectionIds: item.row.sectionIds,
        });
        used.set(period, occupants);
      }
      const capacityStatus: CapacityStatus = item.required === null ? 'UNKNOWN' : 'KNOWN';
      assignmentByIndex.set(item.index, {
        roomId: chosen._id,
        roomNumber: chosen.roomNumber,
        roomType: chosen.roomType,
        building: chosen.building,
        roomFloor: floorOfRoomNumber(chosen.roomNumber),
        roomCapacity: chosen.capacity,
        cohortSize: item.required,
        capacityStatus,
      });
    }
    occupancy.set(chosen._id, used);
  }

  // -------------------------------------------------------------------------
  // Phase 2: Combined lectures (THEATRE) and single-section lectures (CLASS)
  // -------------------------------------------------------------------------
  for (const { row, index } of indexed) {
    if (!isAllocatable(row) || isLabRow(row)) continue; // specials & already-allocated labs

    const required = options.requiredCapacity(row);
    const capacityStatus: CapacityStatus = required === null ? 'UNKNOWN' : 'KNOWN';
    const periods = periodRange(row).map((p) => slotKey(row.dayOfWeek, p));
    const label = periodLabel(row);
    // Mutually exclusive alternatives of one elective block may share a room.
    const alternative = alternativeKey(row);

    let chosen: RoomAllocRecord | null = null;
    let failure: string | null = null;

    if (row.meetingType === 'PRACTICAL') {
      const practicalRooms = byType.get('PRACTICAL_LAB') ?? [];
      const pool = (practicalRooms.length > 0 ? practicalRooms : (byType.get('LAB') ?? [])).filter(
        (room) => required === null || room.capacity >= required,
      );
      if (pool.length === 0) {
        failure = `no active PRACTICAL_LAB / LAB room available at ${label}`;
      } else {
        chosen = pickFreeRoom(pool, null, periods, occupancy, NON_ALTERNATIVE);
        if (!chosen) {
          failure = `all ${pool.length} Practical Lab room(s) are occupied at ${label} (${roomListLabel(pool)})`;
        }
      }
    } else if (row.meetingType === 'LISTENING') {
      const langRooms = byType.get('LANGUAGE_LAB') ?? [];
      const pool = langRooms.filter((room) => required === null || room.capacity >= required);
      if (pool.length === 0) {
        failure = `no active Language Lab room available at ${label}`;
      } else {
        chosen = pickFreeRoom(pool, null, periods, occupancy, NON_ALTERNATIVE);
        if (!chosen) {
          failure = `Language Lab is occupied at ${label} (${roomListLabel(pool)})`;
        }
      }
    } else if (isCombinedLecture(row)) {
      const theatres = (byType.get('THEATRE') ?? []).filter(
        (room) => required === null || room.capacity >= required,
      );
      if (theatres.length === 0) {
        const allTheatres = byType.get('THEATRE') ?? [];
        failure = allTheatres.length
          ? `no THEATRE room has capacity >= ${required} students at ${label} (theatres: ${roomListLabel(allTheatres)})`
          : `no active THEATRE room exists at ${label}`;
      } else {
        const groupKey = allocationGroupKey(row);
        const preferred = preferredTheatreByGroup.get(groupKey) ?? null;
        chosen = pickFreeRoom(theatres, preferred, periods, occupancy, alternative);
        if (!chosen) {
          failure = `all ${theatres.length} THEATRE room(s) are occupied at ${label} (${roomListLabel(theatres)})`;
        } else if (!preferred) {
          preferredTheatreByGroup.set(groupKey, chosen);
        }
      }
    } else {
      const homeRoom = options.homeRoomFor?.(row) ?? null;
      if (homeRoom) {
        const active = activeById.get(homeRoom._id);
        const expectedBuilding = buildingForSemester(row.semesterNo);
        if (!active || active.roomType !== 'CLASS') {
          failure = `home room ${homeRoom.roomNumber} is not an active CLASS room`;
        } else if (
          row.semesterNo !== null &&
          row.semesterNo !== undefined &&
          active.building !== expectedBuilding
        ) {
          failure = `home room ${active.roomNumber} is in the ${active.building} building but semester ${row.semesterNo} uses ${expectedBuilding}`;
        } else if (required !== null && active.capacity < required) {
          failure = `home room ${active.roomNumber} (${active.capacity} seats) is too small for ${required} students`;
        } else if (!isRoomFree(active, periods, occupancy, alternative)) {
          const blocker = checkRoomFree(active, periods, occupancy, alternative).blocker;
          failure = homeRoomConflictMessage(active, row, label, blocker);
        } else {
          chosen = active;
        }
      } else {
        const building = buildingForSemester(row.semesterNo);
        const classes = (byType.get('CLASS') ?? []).filter(
          (room) =>
            room.building === building && (required === null || room.capacity >= required),
        );
        if (classes.length === 0) {
          failure = required === null
            ? `no active ${building}-building CLASS room exists at ${label}`
            : `no ${building}-building CLASS room has capacity >= ${required} students at ${label}`;
        } else {
          chosen = pickFreeRoom(classes, null, periods, occupancy, alternative);
          if (!chosen) {
            failure = `all ${classes.length} ${building}-building CLASS room(s) are occupied at ${label} (${roomListLabel(classes)})`;
          }
        }
      }
    }

    if (!chosen) {
      issues.push({
        rowIndex: index,
        courseCode: row.courseCode,
        reason: failure ?? 'no suitable room available',
      });
      continue;
    }

    const used = occupancy.get(chosen._id) ?? new Map<string, RoomOccupant[]>();
    for (const period of periods) {
      const occupants = used.get(period) ?? [];
      occupants.push({
        alternative,
        rowIndex: index,
        courseCode: row.courseCode,
        sectionIds: row.sectionIds,
      });
      used.set(period, occupants);
    }
    occupancy.set(chosen._id, used);

    assignmentByIndex.set(index, {
      roomId: chosen._id,
      roomNumber: chosen.roomNumber,
      roomType: chosen.roomType,
      building: chosen.building,
      roomFloor: floorOfRoomNumber(chosen.roomNumber),
      roomCapacity: chosen.capacity,
      cohortSize: required,
      capacityStatus,
    });
  }

  const rows = inputRows.map((row, index) => {
    const assignment = assignmentByIndex.get(index);
    if (assignment) return { ...row, ...assignment };
    if (!isAllocatable(row)) {
      return {
        ...row,
        roomId: null,
        roomNumber: null,
        roomType: null,
        building: null,
        roomFloor: null,
        roomCapacity: null,
        cohortSize: null,
        capacityStatus: null,
      };
    }
    return {
      ...row,
      roomId: null,
      roomNumber: null,
      roomType: null,
      building: null,
      roomFloor: null,
      roomCapacity: null,
      cohortSize: requiredCohort(row, options),
      capacityStatus: 'UNKNOWN' as CapacityStatus,
    };
  });

  // The branches above narrow the room fields to null intentionally (the
  // contract lets every room field be null for unallocatable rows); the cast
  // acknowledges the long-standing nullable-room shape of this result.
  // The public occupancy keeps its original room id → slot keys shape; the
  // alternative-aware detail stays internal to the allocator.
  const publicOccupancy = new Map<string, Set<string>>();
  for (const [roomId, slots] of occupancy) {
    publicOccupancy.set(roomId, new Set(slots.keys()));
  }
  return { rows: rows as RoomAllocationResult<T>['rows'], issues, occupancy: publicOccupancy };
}

function requiredCohort(row: AllocationInputRow, options: AllocationOptions): number | null {
  return options.requiredCapacity(row);
}

// ---------------------------------------------------------------------------
// Validation of a persisted/allocated set of rows (used by the final audit)
// ---------------------------------------------------------------------------

export interface RoomValidationIssue {
  rowIndex: number;
  courseCode: string;
  code:
    | 'LAB_IN_CLASSROOM'
    | 'CLASSROOM_WRONG_BUILDING'
    | 'CAPACITY_EXCEEDED'
    | 'ROOM_DOUBLE_BOOKED'
    | 'MISSING_ROOM'
    | 'ROOM_TYPE_NOT_ALLOCATABLE'
    | 'MULTIPLE_ROOMS_IMPOSSIBLE'
    | 'NOT_SECTION_HOME_ROOM'
    | 'COMBINED_NOT_IN_THEATRE'
    | 'HOME_ROOM_WRONG_BUILDING'
    | 'LAB_COURSE_SPLIT_ACROSS_ROOMS';
  message: string;
}

export interface RoomValidationOptions {
  /** Same resolver as `AllocationOptions.homeRoomFor`. */
  homeRoomFor?: (row: AllocationInputRow) => RoomAllocRecord | null;
}

export function validateRoomAllocation<
  T extends AllocationInputRow & Partial<RoomAssignment>,
>(
  rows: T[],
  rooms: RoomAllocRecord[],
  requiredCapacity: (row: T) => number | null,
  options: RoomValidationOptions = {},
): RoomValidationIssue[] {
  const roomsById = new Map(rooms.map((r) => [r._id, r]));
  const issues: RoomValidationIssue[] = [];
  const occupancy = new Map<string, number[]>();
  const labRoomByGroup = new Map<string, { roomId: string; roomNumber: string }>();

  rows.forEach((row, index) => {
    if (!isAllocatable(row)) return;
    const code = row.courseCode;
    if (!row.roomId) {
      issues.push({ rowIndex: index, courseCode: code, code: 'MISSING_ROOM', message: 'no room assigned' });
      return;
    }
    const room = roomsById.get(row.roomId);
    if (!room) {
      issues.push({ rowIndex: index, courseCode: code, code: 'ROOM_TYPE_NOT_ALLOCATABLE', message: `room ${row.roomId} not found` });
      return;
    }

    const lab = isLabRow(row);
    const combined = isCombinedLecture(row);

    if (lab && room.roomType !== 'LAB') {
      issues.push({ rowIndex: index, courseCode: code, code: 'LAB_IN_CLASSROOM', message: `LAB scheduled in ${room.roomType} room ${room.roomNumber}` });
    }
    if (lab && room.roomType === 'LAB') {
      const gKey = labGroupKey(row);
      const prev = labRoomByGroup.get(gKey);
      if (!prev) {
        labRoomByGroup.set(gKey, { roomId: room._id, roomNumber: room.roomNumber });
      } else if (prev.roomId !== room._id) {
        issues.push({
          rowIndex: index,
          courseCode: code,
          code: 'LAB_COURSE_SPLIT_ACROSS_ROOMS',
          message: `LAB ${code} (sections ${row.sectionIds.join('+')}) split across ${prev.roomNumber} and ${room.roomNumber}`,
        });
      }
    }

    if (!lab && combined && room.roomType !== 'THEATRE') {
      issues.push({
        rowIndex: index,
        courseCode: code,
        code: 'COMBINED_NOT_IN_THEATRE',
        message: `combined class (${row.sectionIds.join('+')}) scheduled in ${room.roomType} room ${room.roomNumber} (expected THEATRE)`,
      });
    }

    if (!lab && !combined) {
      const expectedHome = options.homeRoomFor?.(row) ?? null;
      if (expectedHome) {
        if (row.roomId !== expectedHome._id) {
          issues.push({
            rowIndex: index,
            courseCode: code,
            code: 'NOT_SECTION_HOME_ROOM',
            message: `section ${row.sectionIds.join('+')} scheduled in ${room.roomNumber} (expected home room ${expectedHome.roomNumber})`,
          });
        }
        if (room.building !== expectedHome.building) {
          issues.push({
            rowIndex: index,
            courseCode: code,
            code: 'HOME_ROOM_WRONG_BUILDING',
            message: `section ${row.sectionIds.join('+')} home room is in ${expectedHome.building} but the row uses ${room.building}`,
          });
        }
      } else {
        const expected = buildingForSemester(row.semesterNo);
        if (room.roomType === 'CLASS' && room.building !== expected) {
          issues.push({ rowIndex: index, courseCode: code, code: 'CLASSROOM_WRONG_BUILDING', message: `Sem ${row.semesterNo} lecture in ${room.building} building room ${room.roomNumber} (expected ${expected})` });
        }
      }
    }

    const required = requiredCapacity(row);
    if (required !== null && room.capacity < required) {
      issues.push({ rowIndex: index, courseCode: code, code: 'CAPACITY_EXCEEDED', message: `room ${room.roomNumber} (${room.capacity}) < required ${required}` });
    }
    for (const p of periodRange(row)) {
      const key = `${room._id}|${slotKey(row.dayOfWeek, p)}`;
      const holders = occupancy.get(key) ?? [];
      holders.push(index);
      occupancy.set(key, holders);
    }
  });

  for (const [key, holders] of occupancy) {
    if (holders.length <= 1) continue;
    // Two sessions may share a room when they are mutually exclusive
    // alternatives of one elective block in the same window (a student takes
    // exactly one of them). Everything else is a real double booking.
    const alternatives = new Set(
      holders.map((index) => alternativeKey(rows[index])),
    );
    const onlyOneAlternative = alternatives.size === 1;
    const sharedAlternative = onlyOneAlternative ? [...alternatives][0] : NON_ALTERNATIVE;
    const allAlternatives = onlyOneAlternative && sharedAlternative !== NON_ALTERNATIVE;
    if (allAlternatives) continue;
    issues.push({ rowIndex: holders[0], courseCode: rows[holders[0]].courseCode, code: 'ROOM_DOUBLE_BOOKED', message: `room double-booked at ${key} by rows ${holders.join(',')}` });
  }
  return issues;
}
