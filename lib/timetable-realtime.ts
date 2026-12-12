import 'server-only';

// Server-side publisher for the `timetable:event` socket channel consumed by
// `lib/useTimetableRealtime.ts`. Events are scoped one of three ways:
//   - lobby payloads go to `lobby:<id>` (staff-only room),
//   - generation payloads go to `generation:<id>` (staff-only room),
//   - unscoped payloads (course requirements, teaching groups) go to every
//     staff role room, because students must never see draft timetables.

import { emitToRoom } from './realtime/emit';

export type TimetableEventType =
  | 'TIMETABLE_MANAGEMENT_STARTED'
  | 'TIMETABLE_EDIT_STARTED'
  | 'LOBBY_CANCELLED'
  | 'LOBBY_MEMBER_JOINED'
  | 'GENERATION_COMPLETED'
  | 'GENERATION_STARTED'
  | 'GENERATION_FAILED'
  | 'SCHEDULE_CREATED'
  | 'SCHEDULE_UPDATED'
  | 'SCHEDULE_DELETED'
  | 'SCHEDULE_LOCKED'
  | 'SCHEDULE_UNLOCKED'
  | 'DRAG_STARTED'
  | 'DRAG_MOVED'
  | 'DRAG_ENDED'
  | 'TIMETABLE_PUBLISHED'
  | 'TIMETABLE_DELETED'
  | 'COURSE_REQUIREMENT_CREATED'
  | 'COURSE_REQUIREMENT_UPDATED'
  | 'COURSE_REQUIREMENT_DELETED'
  | 'TEACHING_GROUP_CREATED'
  | 'TEACHING_GROUP_UPDATED'
  | 'TEACHING_GROUP_DELETED'
  | 'SNAPSHOT_STATE';

const STAFF_ROLE_ROOMS = ['role:admin', 'role:lecturer', 'role:student-affair'];

export interface TimetableEventPayload {
  type: TimetableEventType;
  lobbyId?: string | null;
  generationId?: string | null;
  [key: string]: unknown;
}

/**
 * Publish a timetable realtime event. Payloads carrying a `lobbyId` and/or
 * `generationId` are delivered to that scope; unscoped payloads are delivered
 * to all staff (the client filters by scope itself).
 */
export function emitTimetableEvent(payload: TimetableEventPayload): void {
  const { lobbyId, generationId, ...rest } = payload;
  const event: Record<string, unknown> = { ...rest, type: payload.type };
  if (lobbyId) event.lobbyId = lobbyId;
  if (generationId) event.generationId = generationId;

  let scoped = false;
  if (lobbyId) {
    emitToRoom(`lobby:${lobbyId}`, 'timetable:event', event);
    scoped = true;
  }
  if (generationId) {
    emitToRoom(`generation:${generationId}`, 'timetable:event', event);
    scoped = true;
  }
  if (!scoped) {
    for (const room of STAFF_ROLE_ROOMS) emitToRoom(room, 'timetable:event', event);
  }
}
