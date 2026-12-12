'use client';

import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { getSocket, useRealtime } from '@/lib/realtime/client';
import { useSession } from './session';

export interface PresenceEntry {
  online: boolean;
  last_seen: number;
}

interface PresenceContextValue {
  presence: Record<string, PresenceEntry>;
  getPresence: (email: string) => PresenceEntry;
}

const PresenceContext = createContext<PresenceContextValue>({
  presence: {},
  getPresence: () => ({ online: false, last_seen: 0 }),
});

const HEARTBEAT_MS = 30000;

function persistLastSeen(ts: number) {
  const body = JSON.stringify({ last_seen: ts });
  if (navigator.sendBeacon) {
    navigator.sendBeacon('/api/presence', new Blob([body], { type: 'application/json' }));
  } else {
    fetch('/api/presence', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {});
  }
}

/**
 * Live presence comes from the Socket.IO connection: the server tracks one
 * socket per user and broadcasts `presence:sync` on connect plus
 * `presence:update` transitions. Offline entries keep their last-seen
 * timestamp (also refreshable per user through GET /api/presence).
 */
export function PresenceProvider({ children }: { children: ReactNode }) {
  const { user } = useSession();
  const me = user?.email ?? '';
  const [presence, setPresence] = useState<Record<string, PresenceEntry>>({});

  useRealtime<{ online: string[]; me?: { email: string } }>('presence:sync', (payload) => {
    if (!payload) return;
    const onlineSet = new Set(payload.online ?? []);
    const now = Date.now();
    setPresence((prev) => {
      const next: Record<string, PresenceEntry> = {};
      for (const email of onlineSet) next[email] = { online: true, last_seen: now };
      for (const [email, entry] of Object.entries(prev)) {
        if (next[email]) continue;
        next[email] = { online: false, last_seen: entry.last_seen };
      }
      return next;
    });
  });

  useRealtime<{ email: string; online: boolean; last_seen: number }>('presence:update', (payload) => {
    if (!payload?.email) return;
    setPresence((prev) => ({
      ...prev,
      [payload.email]: { online: payload.online, last_seen: payload.last_seen ?? prev[payload.email]?.last_seen ?? Date.now() },
    }));
  });

  useEffect(() => {
    if (!me) return;
    const socket = getSocket();
    const heartbeat = setInterval(() => {
      if (socket.connected) socket.emit('presence:heartbeat');
    }, HEARTBEAT_MS);

    const onPageHide = (e: BeforeUnloadEvent | PageTransitionEvent) => {
      if (e.type === 'pagehide' || document.visibilityState === 'hidden') {
        persistLastSeen(Date.now());
      }
    };
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onPageHide);

    return () => {
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onPageHide);
      clearInterval(heartbeat);
      persistLastSeen(Date.now());
    };
  }, [me]);

  const getPresence = useCallback(
    (email: string): PresenceEntry => presence[email] ?? { online: false, last_seen: 0 },
    [presence]
  );

  return (
    <PresenceContext.Provider value={{ presence, getPresence }}>{children}</PresenceContext.Provider>
  );
}

export function usePresence(): PresenceContextValue {
  return useContext(PresenceContext);
}
