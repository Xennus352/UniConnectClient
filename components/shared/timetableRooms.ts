// ============================================================================
// components/shared/timetableRooms.ts
//
// Pure timetable room/section presentation helpers shared by every timetable
// view (published, draft preview, section, lecturer, student, Lab Timetable).
//
// Presentation contract (PHASE_2G114):
//   • LECTURE rows        → "Section A | Section Room: M104"
//                           "Sections: A+B+C | Section Room: M104" (combined)
//   • LAB rows            → "Lab Room: M106"
//                           "Sections: A+B+C | Lab Room: M106"   (combined)
//   • Missing assignment  → "Room not assigned" (never fabricated)
//
// Rows are classified by the persisted `meetingType`/`scheduleType` — never by
// the room's name. A room assignment is authoritative; section membership
// comes from the persisted `sections` list.
// ============================================================================

export interface TimetableRoomRow {
  scheduleId?: string;
  courseCode?: string;
  meetingType?: 'LECTURE' | 'LAB' | 'PRACTICAL' | 'LISTENING' | null;
  scheduleType?: string;
  sections?: string[];
  sectionName?: string;
  teachingGroupId?: string | null;
  roomId?: string | null;
  roomNumber?: string | null;
  roomType?: string | null;
  building?: string | null;
}

/** True when the row is a LAB session (never classified by room name). */
export function isLabRow(row: TimetableRoomRow): boolean {
  return row.meetingType === 'LAB';
}

/** True when the row belongs to a combined delivery (sections from data only). */
export function isCombinedRow(row: TimetableRoomRow): boolean {
  return !!row.teachingGroupId || (Array.isArray(row.sections) && row.sections.length > 1);
}

/** Persisted participating sections, in persisted order. */
export function sectionsOfRow(row: TimetableRoomRow): string[] {
  if (Array.isArray(row.sections) && row.sections.length > 0) {
    return row.sections.map((s) => String(s).trim()).filter(Boolean);
  }
  if (row.sectionName && row.sectionName.trim()) {
    return [row.sectionName.trim()];
  }
  return [];
}

/** Compact membership label: "A", "A+B+C", or '' when unknown. */
export function sectionMembership(row: TimetableRoomRow): string {
  return sectionsOfRow(row).join('+');
}

export interface RoomCaption {
  /** Full caption line, e.g. "Sections: A+B+C | Section Room: M104". */
  text: string;
  /** Room number only (null when unassigned). */
  roomNumber: string | null;
  /** True when the row has no room assignment. */
  missingRoom: boolean;
  /** True for LAB rows. */
  isLab: boolean;
  /** True for combined deliveries. */
  isCombined: boolean;
}

/**
 * Build the canonical room caption for a timetable row.
 *
 * The caption is derived ONLY from persisted fields: sections, meetingType,
 * scheduleType and the room assignment. No room is invented when missing.
 */
export function roomCaption(row: TimetableRoomRow): RoomCaption {
  const sections = sectionsOfRow(row);
  const membership = sections.join('+');
  const isCombined = isCombinedRow(row);
  const isLab = isLabRow(row);
  const prefix = isCombined ? `Sections: ${membership}` : `Section ${sections[0] ?? '—'}`;

  if (!row.roomNumber) {
    return {
      text: `${prefix} | Room not assigned`,
      roomNumber: null,
      missingRoom: true,
      isLab,
      isCombined,
    };
  }
  const roomLabel = isLab ? `Lab Room: ${row.roomNumber}` : `Section Room: ${row.roomNumber}`;
  return {
    text: `${prefix} | ${roomLabel}`,
    roomNumber: row.roomNumber,
    missingRoom: false,
    isLab,
    isCombined,
  };
}

/** Just the room clause (no section prefix): "Section Room: M104" / "Lab Room: M106" / "Room not assigned". */
export function roomOnlyCaption(row: TimetableRoomRow): string {
  if (!row.roomNumber) return 'Room not assigned';
  return isLabRow(row) ? `Lab Room: ${row.roomNumber}` : `Section Room: ${row.roomNumber}`;
}
