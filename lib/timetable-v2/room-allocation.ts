import { periodRange } from './constraints';
import type {
  V2RoomRef,
  V2RoomType,
  V2ScheduledSession,
  V2SectionRoomRef,
  V2ValidationIssue,
} from './types';

export type V2UnallocatedSession = Omit<
  V2ScheduledSession,
  'roomId' | 'roomNumber' | 'roomType' | 'building'
>;

export interface V2RoomAllocationResult {
  ok: boolean;
  sessions: V2ScheduledSession[];
  issues: V2ValidationIssue[];
}

function isRoomFree(
  roomId: string,
  dayOfWeek: number,
  periods: number[],
  occ: Map<string, Set<string>>,
): boolean {
  const used = occ.get(roomId);
  if (!used) return true;
  return periods.every((p) => !used.has(`${dayOfWeek}:${p}`));
}

function occupyRoom(
  roomId: string,
  dayOfWeek: number,
  periods: number[],
  occ: Map<string, Set<string>>,
): void {
  const used = occ.get(roomId) ?? new Set<string>();
  for (const p of periods) used.add(`${dayOfWeek}:${p}`);
  occ.set(roomId, used);
}

function expectedBuildingForSemester(semesterNo: number): 'MAIN' | 'NEW' {
  return semesterNo >= 1 && semesterNo <= 4 ? 'NEW' : 'MAIN';
}

/**
 * Independent V2 room allocator.
 *
 * Room allocation rules:
 * 1. LAB -> Computer Labs (roomType === 'LAB', i.e. MB-106..MB-109).
 * 2. PRACTICAL -> Practical Lab (roomType === 'PRACTICAL_LAB').
 * 3. LISTENING -> Language Lab (roomType === 'LANGUAGE_LAB').
 * 4. Combined LECTURE -> Theatre (T101, T102; roomType === 'THEATRE').
 * 5. Single-section LECTURE -> section home CLASS room, or free CLASS room in building.
 * 6. Strict room exclusivity: no room hosts two sessions at the same (day, period).
 * 7. Practical Lab and Language Lab can NEVER be used as Combined Class rooms.
 */
export function allocateV2Rooms(
  sessions: readonly V2UnallocatedSession[],
  rooms: readonly V2RoomRef[],
  sectionRooms: readonly V2SectionRoomRef[],
  externalSessions: readonly V2ScheduledSession[] = [],
): V2RoomAllocationResult {
  const activeRooms = rooms.filter((r) => r.isActive);
  const byType = new Map<V2RoomType, V2RoomRef[]>();
  const byId = new Map<string, V2RoomRef>();
  for (const r of activeRooms) {
    byId.set(r._id, r);
    const list = byType.get(r.roomType) ?? [];
    list.push(r);
    byType.set(r.roomType, list);
  }
  for (const list of byType.values()) {
    list.sort((a, b) => a.roomNumber.localeCompare(b.roomNumber));
  }

  const homeRoomBySemSec = new Map<string, V2RoomRef>();
  for (const sr of sectionRooms) {
    const room = byId.get(sr.roomId);
    if (room && room.roomType === 'CLASS') {
      homeRoomBySemSec.set(`${sr.semesterId}|${sr.sectionId}`, room);
    }
  }

  // Deterministic ordering: Combined LECTURE -> PRACTICAL/LISTENING -> LAB -> Single LECTURE
  const priorityOf = (s: V2UnallocatedSession): number => {
    if (s.combinedClassId || s.sectionIds.length > 1) return 0;
    if (s.meetingType === 'PRACTICAL' || s.meetingType === 'LISTENING') return 1;
    if (s.meetingType === 'LAB') return 2;
    return 3;
  };

  const ordered = sessions
    .map((s, idx) => ({ s, idx }))
    .sort(
      (a, b) =>
        priorityOf(a.s) - priorityOf(b.s) ||
        a.s.courseCode.localeCompare(b.s.courseCode) ||
        a.s.dayOfWeek - b.s.dayOfWeek ||
        a.s.startPeriodNo - b.s.startPeriodNo ||
        a.idx - b.idx,
    );

  const occupancy = new Map<string, Set<string>>();
  // Phase 2.6: Pre-seed global physical room occupancy from other semesters' active schedules
  for (const ext of externalSessions) {
    if (!ext.roomId) continue;
    occupyRoom(ext.roomId, ext.dayOfWeek, periodRange(ext.startPeriodNo, ext.endPeriodNo), occupancy);
  }
  const preferredRoomByKey = new Map<string, V2RoomRef>();
  const allocated = new Array<V2ScheduledSession | null>(sessions.length).fill(null);
  const issues: V2ValidationIssue[] = [];

  for (const { s, idx } of ordered) {
    const periods = periodRange(s.startPeriodNo, s.endPeriodNo);
    const isCombined = Boolean(s.combinedClassId || s.sectionIds.length > 1);
    let chosen: V2RoomRef | null = null;
    let reason: string | null = null;

    if (isCombined) {
      if (s.meetingType !== 'LECTURE') {
        reason = `Combined Class is forbidden for ${s.meetingType} (${s.courseCode})`;
      } else {
        const theatres = byType.get('THEATRE') ?? [];
        const prefKey = `THEATRE|${s.combinedClassId ?? s.courseId}`;
        const pref = preferredRoomByKey.get(prefKey) ?? null;
        if (pref && isRoomFree(pref._id, s.dayOfWeek, periods, occupancy)) {
          chosen = pref;
        } else {
          chosen = theatres.find((t) => isRoomFree(t._id, s.dayOfWeek, periods, occupancy)) ?? null;
          if (chosen && !pref) preferredRoomByKey.set(prefKey, chosen);
        }
        if (!chosen) {
          reason = `No free THEATRE room (T101/T102) available for Combined Lecture ${s.courseCode} on Day ${s.dayOfWeek} P${s.startPeriodNo}-P${s.endPeriodNo}`;
        }
      }
    } else if (s.meetingType === 'LAB') {
      const labs = byType.get('LAB') ?? [];
      const prefKey = `LAB|${s.semesterId}|${s.sectionIds.join('+')}|${s.courseId}`;
      const pref = preferredRoomByKey.get(prefKey) ?? null;
      if (pref && isRoomFree(pref._id, s.dayOfWeek, periods, occupancy)) {
        chosen = pref;
      } else {
        chosen = labs.find((l) => isRoomFree(l._id, s.dayOfWeek, periods, occupancy)) ?? null;
        if (chosen && !pref) preferredRoomByKey.set(prefKey, chosen);
      }
      if (!chosen) {
        reason = `No free Computer Lab (MB-106..MB-109) available for ${s.courseCode} on Day ${s.dayOfWeek} P${s.startPeriodNo}-P${s.endPeriodNo}`;
      }
    } else if (s.meetingType === 'PRACTICAL') {
      const practicalLabs = byType.get('PRACTICAL_LAB') ?? [];
      chosen =
        practicalLabs.find((l) => isRoomFree(l._id, s.dayOfWeek, periods, occupancy)) ?? null;
      if (!chosen) {
        reason = `No free Practical Lab available for ${s.courseCode} on Day ${s.dayOfWeek} P${s.startPeriodNo}-P${s.endPeriodNo}`;
      }
    } else if (s.meetingType === 'LISTENING') {
      const languageLabs = byType.get('LANGUAGE_LAB') ?? [];
      chosen =
        languageLabs.find((l) => isRoomFree(l._id, s.dayOfWeek, periods, occupancy)) ?? null;
      if (!chosen) {
        reason = `No free Language Lab available for ${s.courseCode} on Day ${s.dayOfWeek} P${s.startPeriodNo}-P${s.endPeriodNo}`;
      }
    } else {
      // Single-section LECTURE -> prefer home room, else free CLASS room in expected building, else any free CLASS room
      const home = homeRoomBySemSec.get(`${s.semesterId}|${s.sectionIds[0] ?? ''}`) ?? null;
      if (home && isRoomFree(home._id, s.dayOfWeek, periods, occupancy)) {
        chosen = home;
      } else {
        const expectedBld = expectedBuildingForSemester(s.semesterNo);
        const classRooms = byType.get('CLASS') ?? [];
        const sameBuilding = classRooms.filter((c) => c.building === expectedBld);
        chosen =
          sameBuilding.find((c) => isRoomFree(c._id, s.dayOfWeek, periods, occupancy)) ??
          classRooms.find((c) => isRoomFree(c._id, s.dayOfWeek, periods, occupancy)) ??
          null;
      }
      if (!chosen) {
        reason = `No free Classroom available for ${s.courseCode} on Day ${s.dayOfWeek} P${s.startPeriodNo}-P${s.endPeriodNo}`;
      }
    }

    if (!chosen) {
      issues.push({
        code: 'ROOM_ALLOCATION_FAILED',
        category: 'ROOM',
        message: reason ?? `Could not allocate room for ${s.courseCode}`,
        courseCode: s.courseCode,
        semesterNo: s.semesterNo,
        dayOfWeek: s.dayOfWeek,
        periodNo: s.startPeriodNo,
      });
      continue;
    }

    occupyRoom(chosen._id, s.dayOfWeek, periods, occupancy);
    allocated[idx] = {
      ...s,
      roomId: chosen._id,
      roomNumber: chosen.roomNumber,
      roomType: chosen.roomType,
      building: chosen.building,
    };
  }

  return {
    ok: issues.length === 0,
    sessions: allocated.filter((x): x is V2ScheduledSession => x !== null),
    issues,
  };
}

/** Independent room-integrity check on a finalized schedule list (including global cross-semester exclusivity). */
export function validateV2RoomAssignments(
  sessions: readonly V2ScheduledSession[],
  externalSessions: readonly V2ScheduledSession[] = [],
): V2ValidationIssue[] {
  const issues: V2ValidationIssue[] = [];
  const roomOcc = new Map<string, V2ScheduledSession>();

  for (const ext of externalSessions) {
    if (!ext.roomId) continue;
    for (const p of periodRange(ext.startPeriodNo, ext.endPeriodNo)) {
      const key = `${ext.roomId}|${ext.dayOfWeek}|${p}`;
      if (!roomOcc.has(key)) roomOcc.set(key, ext);
    }
  }

  for (const s of sessions) {
    const isResidual = s.activityKind === 'LMS' || s.activityKind === 'ASSIGNMENT';
    // Residual LMS/Assignment activities without a physical room pass through cleanly without consuming rooms
    if (isResidual && !s.roomId) continue;
    const isCombined = Boolean(s.combinedClassId || s.sectionIds.length > 1);

    if (!s.roomId || !s.roomNumber) {
      issues.push({
        code: 'MISSING_ROOM',
        category: 'ROOM',
        message: `${s.courseCode} on Day ${s.dayOfWeek} P${s.startPeriodNo} has no room assigned`,
        courseCode: s.courseCode,
        dayOfWeek: s.dayOfWeek,
        periodNo: s.startPeriodNo,
      });
      continue;
    }

    if (isCombined && (s.roomType === 'PRACTICAL_LAB' || s.roomType === 'LANGUAGE_LAB')) {
      issues.push({
        code: 'INVALID_COMBINED_ROOM',
        category: 'ROOM',
        message: `${s.roomNumber} (${s.roomType}) cannot be used as a Combined Class room`,
        courseCode: s.courseCode,
      });
    }
    if (isCombined && s.meetingType === 'LECTURE' && s.roomType !== 'THEATRE') {
      issues.push({
        code: 'COMBINED_REQUIRES_THEATRE',
        category: 'ROOM',
        message: `Combined Lecture ${s.courseCode} must use a THEATRE room, got ${s.roomNumber} (${s.roomType})`,
        courseCode: s.courseCode,
      });
    }
    if (s.meetingType === 'LAB' && s.roomType !== 'LAB') {
      issues.push({
        code: 'LAB_WRONG_ROOM_TYPE',
        category: 'ROOM',
        message: `LAB session ${s.courseCode} must use a LAB room, got ${s.roomNumber} (${s.roomType})`,
        courseCode: s.courseCode,
      });
    }
    if (s.meetingType === 'PRACTICAL' && s.roomType !== 'PRACTICAL_LAB') {
      issues.push({
        code: 'PRACTICAL_WRONG_ROOM_TYPE',
        category: 'ROOM',
        message: `PRACTICAL session ${s.courseCode} must use Practical Lab, got ${s.roomNumber} (${s.roomType})`,
        courseCode: s.courseCode,
      });
    }
    if (s.meetingType === 'LISTENING' && s.roomType !== 'LANGUAGE_LAB') {
      issues.push({
        code: 'LISTENING_WRONG_ROOM_TYPE',
        category: 'ROOM',
        message: `LISTENING session ${s.courseCode} must use Language Lab, got ${s.roomNumber} (${s.roomType})`,
        courseCode: s.courseCode,
      });
    }

    for (const p of periodRange(s.startPeriodNo, s.endPeriodNo)) {
      const key = `${s.roomId}|${s.dayOfWeek}|${p}`;
      const prev = roomOcc.get(key);
      if (prev) {
        issues.push({
          code: 'ROOM_DOUBLE_BOOKING',
          category: 'ROOM',
          message: `Room ${s.roomNumber} double-booked on Day ${s.dayOfWeek} P${p}: ${prev.courseCode} vs ${s.courseCode}`,
          courseCode: s.courseCode,
          dayOfWeek: s.dayOfWeek,
          periodNo: p,
        });
      } else {
        roomOcc.set(key, s);
      }
    }
  }

  return issues;
}
