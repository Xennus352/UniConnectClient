'use client';

// Socket.IO timetable realtime: replaces the old SSE stream from the Spring
// backend. Staff join a room scoped to their lobby or generation and receive
// every `TIMETABLE_REALTIME_EVENTS` payload published there.

import { useEffect, useRef } from 'react';
import { getSocket, joinRoom, leaveRoom, useRealtime } from './realtime/client';

/**
 * Realtime events pushed by the timetable services. Every payload carries a
 * `type` field naming the event; additional fields are event-specific
 * (generationId, scheduleId, lockOwner, day, ...).
 */
export interface TimetableRealtimeEvent {
  type: string;
  lobbyId?: string;
  generationId?: string;
  termId?: string;
  mode?: string;
  scheduleId?: string | null;
  staffId?: string | null;
  staffName?: string | null;
  lockOwner?: string | null;
  expiresAt?: string | null;
  day?: number | null;
  period?: number | null;
  span?: number | null;
  /** Per-gesture token sent by the dragging client (self-event filter). */
  dragId?: string | null;
  requirementId?: string;
  courseId?: string;
  courseCode?: string;
  groupId?: string;
  [key: string]: unknown;
}

export const TIMETABLE_REALTIME_EVENTS = {
  MANAGEMENT_STARTED: 'TIMETABLE_MANAGEMENT_STARTED',
  EDIT_STARTED: 'TIMETABLE_EDIT_STARTED',
  LOBBY_CANCELLED: 'LOBBY_CANCELLED',
  LOBBY_MEMBER_JOINED: 'LOBBY_MEMBER_JOINED',
  GENERATION_COMPLETED: 'GENERATION_COMPLETED',
  GENERATION_STARTED: 'GENERATION_STARTED',
  GENERATION_FAILED: 'GENERATION_FAILED',
  SCHEDULE_CREATED: 'SCHEDULE_CREATED',
  SCHEDULE_UPDATED: 'SCHEDULE_UPDATED',
  SCHEDULE_DELETED: 'SCHEDULE_DELETED',
  SCHEDULE_LOCKED: 'SCHEDULE_LOCKED',
  SCHEDULE_UNLOCKED: 'SCHEDULE_UNLOCKED',
  DRAG_STARTED: 'DRAG_STARTED',
  DRAG_MOVED: 'DRAG_MOVED',
  DRAG_ENDED: 'DRAG_ENDED',
  TIMETABLE_PUBLISHED: 'TIMETABLE_PUBLISHED',
  TIMETABLE_DELETED: 'TIMETABLE_DELETED',
  COURSE_REQUIREMENT_CREATED: 'COURSE_REQUIREMENT_CREATED',
  COURSE_REQUIREMENT_UPDATED: 'COURSE_REQUIREMENT_UPDATED',
  COURSE_REQUIREMENT_DELETED: 'COURSE_REQUIREMENT_DELETED',
  TEACHING_GROUP_CREATED: 'TEACHING_GROUP_CREATED',
  TEACHING_GROUP_UPDATED: 'TEACHING_GROUP_UPDATED',
  TEACHING_GROUP_DELETED: 'TEACHING_GROUP_DELETED',
  SNAPSHOT_STATE: 'SNAPSHOT_STATE',
} as const;

type Scope = { kind: 'lobby' | 'generation'; id: string };

function matchesScope(event: TimetableRealtimeEvent, scope: Scope): boolean {
  if (scope.kind === 'lobby') {
    if (event.lobbyId === scope.id) return true;
    return event.lobbyId === undefined && event.generationId === undefined;
  }
  if (event.generationId === scope.id) return true;
  return event.generationId === undefined && event.lobbyId === undefined;
}

function useScopedTimetableRealtime(
  scope: Scope | null,
  onEvent: (event: TimetableRealtimeEvent) => void,
  onConnected?: () => void
): void {
  const onEventRef = useRef(onEvent);
  useEffect(() => {
    onEventRef.current = onEvent;
  }, [onEvent]);
  const onConnectedRef = useRef(onConnected);
  useEffect(() => {
    onConnectedRef.current = onConnected;
  }, [onConnected]);

  const room = scope ? `${scope.kind}:${scope.id}` : null;
  const scopeRef = useRef(scope);
  useEffect(() => {
    scopeRef.current = scope;
  }, [scope]);

  useEffect(() => {
    if (!room) return;
    let active = true;
    const socket = getSocket();
    // The socket auto-rejoins rooms after a reconnect; ask the server to grant
    // this one too, and treat a successful join (or reconnect) as the signal
    // that events may have been missed → consumers re-fetch authority.
    joinRoom(room, (result) => {
      if (active && result?.ok) onConnectedRef.current?.();
    });
    const announce = () => {
      if (active) onConnectedRef.current?.();
    };
    socket.on('connect', announce);
    return () => {
      active = false;
      socket.off('connect', announce);
      leaveRoom(room);
    };
  }, [room]);

  useRealtime<TimetableRealtimeEvent>('timetable:event', (event) => {
    const current = scopeRef.current;
    if (!current || !event || typeof event.type !== 'string') return;
    if (!matchesScope(event, current)) return;
    onEventRef.current(event);
  });
}

/** Realtime for a generation lobby (staff only). */
export function useTimetableRealtime(
  lobbyId: string | null | undefined,
  onEvent: (event: TimetableRealtimeEvent) => void,
  onConnected?: () => void
): void {
  useScopedTimetableRealtime(lobbyId ? { kind: 'lobby', id: lobbyId } : null, onEvent, onConnected);
}

/** Realtime for a single generation draft (works without a lobby). */
export function useTimetableRealtimeGeneration(
  generationId: string | null | undefined,
  onEvent: (event: TimetableRealtimeEvent) => void,
  onConnected?: () => void
): void {
  useScopedTimetableRealtime(generationId ? { kind: 'generation', id: generationId } : null, onEvent, onConnected);
}
