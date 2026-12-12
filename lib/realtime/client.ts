'use client';

// Browser-side Socket.IO client.
//
// One shared connection per tab, authenticated by the same httpOnly session
// cookie as the REST API (see server.mjs). Components subscribe to named
// events with `useRealtime` and join scoped rooms with `useRoom`; rooms are
// re-joined automatically after a reconnect.

import { useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';

let socket: Socket | null = null;
const joinedRooms = new Set<string>();

export function getSocket(): Socket {
  if (!socket) {
    socket = io({
      path: '/socket.io',
      withCredentials: true,
      // Vercel Functions pin a Socket.IO upgrade to one instance; HTTP
      // long-polling would land on arbitrary instances, so use WebSocket only.
      transports: ['websocket'],
      reconnectionDelay: 800,
      reconnectionDelayMax: 8000,
    });
    // A reconnect starts a fresh server-side socket that knows nothing about
    // the rooms this tab had joined, so re-join them all.
    socket.on('connect', () => {
      for (const room of joinedRooms) socket?.emit('join', room);
    });
  }
  return socket;
}

/** Join a scoped room (`conversation:<id>`, `generation:<id>`, `lobby:<id>`). */
export function joinRoom(room: string, ack?: (result: { ok: boolean }) => void): void {
  joinedRooms.add(room);
  const s = getSocket();
  if (s.connected) s.emit('join', room, ack);
}

export function leaveRoom(room: string): void {
  joinedRooms.delete(room);
  const s = getSocket();
  if (s.connected) s.emit('leave', room);
}

export function sendTyping(conversationId: string, typing: boolean): void {
  const s = getSocket();
  if (s.connected) s.emit('typing', { conversationId, typing });
}

export type SocketStatus = 'connecting' | 'connected' | 'disconnected';

export function useSocketStatus(): SocketStatus {
  const [status, setStatus] = useState<SocketStatus>('connecting');
  useEffect(() => {
    const s = getSocket();
    const onConnect = () => setStatus('connected');
    const onDisconnect = () => setStatus('disconnected');
    const onReconnectAttempt = () => setStatus('connecting');
    if (s.connected) setStatus('connected');
    s.on('connect', onConnect);
    s.on('disconnect', onDisconnect);
    s.io.on('reconnect_attempt', onReconnectAttempt);
    return () => {
      s.off('connect', onConnect);
      s.off('disconnect', onDisconnect);
      s.io.off('reconnect_attempt', onReconnectAttempt);
    };
  }, []);
  return status;
}

/** Subscribe to one realtime event for the lifetime of the component. */
export function useRealtime<T = unknown>(event: string, handler: (payload: T) => void): void {
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  }, [handler]);
  useEffect(() => {
    const s = getSocket();
    const listener = (payload: T) => ref.current(payload);
    s.on(event, listener);
    return () => {
      s.off(event, listener);
    };
  }, [event]);
}

/** Subscribe to several events at once: `{ 'post:new': handler, ... }`. */
export function useRealtimeMap(handlers: Record<string, (payload: unknown) => void>): void {
  const ref = useRef(handlers);
  useEffect(() => {
    ref.current = handlers;
  }, [handlers]);
  useEffect(() => {
    const s = getSocket();
    const entries = Object.keys(handlers).map((event) => {
      const listener = (payload: unknown) => ref.current[event]?.(payload);
      s.on(event, listener);
      return [event, listener] as const;
    });
    return () => {
      for (const [event, listener] of entries) s.off(event, listener);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- key set is stable per component
  }, [Object.keys(handlers).sort().join('|')]);
}

/** Join a room while mounted (and after every reconnect). */
export function useRoom(room: string | null | undefined): void {
  useEffect(() => {
    if (!room) return;
    joinRoom(room);
    return () => leaveRoom(room);
  }, [room]);
}
