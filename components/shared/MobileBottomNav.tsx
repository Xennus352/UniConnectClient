'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import {
  LayoutDashboard,
  Newspaper,
  MessageSquare,
  CalendarDays,
  ClipboardCheck,
  CalendarCheck,
  FileText,
  Menu,
} from 'lucide-react';
import { useRealtime } from '@/lib/realtime/client';
import { useSession } from './session';
import type { UserRole } from './constants';

interface MobileBottomNavProps {
  role: UserRole;
  basePath: string;
  activePage: string;
  onOpenMenu: () => void;
}

interface BottomNavItem {
  id: string;
  label: string;
  icon: React.ComponentType<{ size?: number; strokeWidth?: number }>;
}

const ROLE_BOTTOM_ITEMS: Record<UserRole, BottomNavItem[]> = {
  student: [
    { id: 'feed', label: 'Feed', icon: Newspaper },
    { id: 'timetable', label: 'Timetable', icon: CalendarDays },
    { id: 'messages', label: 'Chat', icon: MessageSquare },
    { id: 'exam-results', label: 'Results', icon: FileText },
  ],
  lecturer: [
    { id: 'feed', label: 'Feed', icon: Newspaper },
    { id: 'roll-call', label: 'Roll Call', icon: ClipboardCheck },
    { id: 'timetable', label: 'Timetable', icon: CalendarDays },
    { id: 'messages', label: 'Chat', icon: MessageSquare },
  ],
  'student-affair': [
    { id: 'dashboard', label: 'Home', icon: LayoutDashboard },
    { id: 'feed', label: 'Feed', icon: Newspaper },
    { id: 'events', label: 'Events', icon: CalendarCheck },
    { id: 'messages', label: 'Chat', icon: MessageSquare },
  ],
  admin: [
    { id: 'dashboard', label: 'Home', icon: LayoutDashboard },
    { id: 'feed', label: 'Feed', icon: Newspaper },
    { id: 'timetable', label: 'Schedule', icon: CalendarDays },
    { id: 'messages', label: 'Chat', icon: MessageSquare },
  ],
};

export default function MobileBottomNav({
  role,
  basePath,
  activePage,
  onOpenMenu,
}: MobileBottomNavProps) {
  const { user: session } = useSession();
  const me = session?.email ?? '';
  const [unreadMessages, setUnreadMessages] = useState(0);

  const loadCounts = useCallback(async () => {
    if (!me) return;
    try {
      const res = await fetch('/api/unread-counts', { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as { messages?: number };
      setUnreadMessages(data.messages ?? 0);
    } catch {
      // best-effort badge
    }
  }, [me]);

  useEffect(() => {
    void loadCounts();
  }, [loadCounts]);

  useRealtime('message:new', () => void loadCounts());
  useRealtime('message:read', () => void loadCounts());
  useRealtime('conversation:updated', () => void loadCounts());

  const items = ROLE_BOTTOM_ITEMS[role];

  return (
    <nav
      aria-label="Mobile quick navigation"
      className="shrink-0 z-30 lg:hidden px-3 pt-1.5"
      style={{ paddingBottom: 'max(0.5rem, env(safe-area-inset-bottom, 0px))' }}
    >
      <div
        className="mx-auto max-w-[500px] rounded-[22px] px-2 py-1 flex items-center justify-around gap-1"
        style={{
          background: 'var(--sidebar-drawer-bg)',
          backdropFilter: 'saturate(200%) blur(26px)',
          WebkitBackdropFilter: 'saturate(200%) blur(26px)',
          border: '1px solid var(--glass-border)',
          boxShadow: 'var(--shadow-md)',
        }}
      >
        {items.map((item) => {
          const Icon = item.icon;
          const isActive = activePage === item.id;
          const href = item.id === 'dashboard' ? basePath : `${basePath}/${item.id}`;
          const showBadge = item.id === 'messages' && unreadMessages > 0;

          return (
            <Link
              key={item.id}
              href={href}
              className="relative flex flex-col items-center justify-center min-w-[54px] min-h-[44px] px-2.5 py-1 rounded-[14px] transition-all duration-150"
              style={{
                background: isActive ? 'var(--sidebar-active-bg)' : 'transparent',
                color: isActive ? 'var(--sidebar-active-text)' : 'var(--text-light)',
              }}
            >
              <span className="relative">
                <Icon size={18} strokeWidth={isActive ? 2.2 : 1.75} />
                {showBadge && (
                  <span
                    className="absolute -top-1.5 -right-2 min-w-[15px] h-[15px] px-1 rounded-full bg-error text-error-content text-[9px] font-bold flex items-center justify-center leading-none"
                    style={{ border: '1.5px solid var(--surface-solid)' }}
                  >
                    {unreadMessages > 99 ? '99+' : unreadMessages}
                  </span>
                )}
              </span>
              <span className="text-[10px] font-semibold mt-0.5 leading-none tracking-[-0.01em]">
                {item.label}
              </span>
            </Link>
          );
        })}

        <button
          type="button"
          onClick={onOpenMenu}
          aria-label="Open full navigation menu"
          className="flex flex-col items-center justify-center min-w-[54px] min-h-[44px] px-2.5 py-1 rounded-[14px] transition-colors cursor-pointer border-none bg-transparent"
          style={{ color: 'var(--text-light)' }}
        >
          <Menu size={18} strokeWidth={1.8} />
          <span className="text-[10px] font-semibold mt-0.5 leading-none tracking-[-0.01em]">
            More
          </span>
        </button>
      </div>
    </nav>
  );
}
