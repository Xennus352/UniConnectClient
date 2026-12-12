'use client';

import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { useRealtime } from '@/lib/realtime/client';
import { MAIN_NAV } from './constants';
import { backendLogout } from './api';
import { useSession } from './session';
import type { UserRole } from './constants';
import type { NavItem } from './types';
import * as Icons from 'lucide-react';

const iconMap: Record<string, React.ComponentType<any>> = {
  LayoutDashboard: Icons.LayoutDashboard,
  Newspaper: Icons.Newspaper,
  Mail: Icons.Mail,
  MessageSquare: Icons.MessageSquare,
  Clapperboard: Icons.Clapperboard,
  GraduationCap: Icons.GraduationCap,
  BookOpen: Icons.BookOpen,
  Presentation: Icons.Presentation,
  Users: Icons.Users,
  FileText: Icons.FileText,
  ClipboardCheck: Icons.ClipboardCheck,
  CalendarDays: Icons.CalendarDays,
  CalendarCog: Icons.CalendarCog,
  Sparkles: Icons.Sparkles,
  Megaphone: Icons.Megaphone,
  CalendarCheck: Icons.CalendarCheck,
  FlaskConical: Icons.FlaskConical,
  Coins: Icons.Coins,
  Search: Icons.Search,
  Settings: Icons.Settings,
  Bell: Icons.Bell,
  ShieldCheck: Icons.ShieldCheck,
  User: Icons.User,
  UserCog: Icons.UserCog,
  Landmark: Icons.Landmark,
  History: Icons.History,
  ClipboardList: Icons.ClipboardList,
  DoorOpen: Icons.DoorOpen,
};

interface SidebarProps {
  basePath: string;
  activePage: string;
  role: UserRole;
  onNavigate?: () => void;
}

const ROLE_LABELS: Record<UserRole, string> = {
  student: 'Student',
  lecturer: 'Lecturer',
  'student-affair': 'Student Affairs',
  admin: 'System Admin',
};

export default function Sidebar({ basePath, activePage, role, onNavigate }: SidebarProps) {
  const router = useRouter();
  const { user: session, refresh } = useSession();
  const me = session?.email ?? '';

  const [unreadMessages, setUnreadMessages] = useState(0);
  const [unreadNotifications, setUnreadNotifications] = useState(0);

  const loadCounts = useCallback(async () => {
    if (!me) return;
    try {
      const res = await fetch('/api/unread-counts', { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as { messages?: number; notifications?: number };
      setUnreadMessages(data.messages ?? 0);
      setUnreadNotifications(data.notifications ?? 0);
    } catch {
      // badges are best-effort
    }
  }, [me]);

  useEffect(() => {
    void loadCounts();
  }, [loadCounts]);

  useRealtime('conversation:new', () => void loadCounts());
  useRealtime('conversation:updated', () => void loadCounts());
  useRealtime('conversation:deleted', () => void loadCounts());
  useRealtime('message:new', () => void loadCounts());
  useRealtime('message:read', () => void loadCounts());
  useRealtime('notification:new', () => void loadCounts());
  useRealtime('notification:read', () => void loadCounts());
  useRealtime('notification:all-read', () => void loadCounts());

  const badgeFor = (id: string): string | undefined => {
    if (id === 'messages') return unreadMessages > 0 ? String(unreadMessages) : undefined;
    if (id === 'notifications') return unreadNotifications > 0 ? String(unreadNotifications) : undefined;
    return undefined;
  };

  const handleLogout = async () => {
    onNavigate?.();
    await backendLogout();
    await refresh();
    router.replace('/');
  };

  return (
    <aside
      className="flex flex-col h-full w-[276px] min-w-[276px] max-w-[85vw] relative overflow-hidden rounded-r-[26px] lg:rounded-[24px] border-r lg:border"
      style={{
        background: 'var(--sidebar-drawer-bg)',
        backdropFilter: 'saturate(200%) blur(34px)',
        WebkitBackdropFilter: 'saturate(200%) blur(34px)',
        borderColor: 'var(--sidebar-border)',
        boxShadow: 'var(--shadow-lg)',
      }}
    >
      {/* Top Specular Liquid Glass Sheen */}
      <div
        className="pointer-events-none absolute inset-x-0 top-0 h-24 opacity-55"
        style={{ background: 'var(--glass-highlight)' }}
      />

      {/* Brand Header — Official UCST Crest Preserved */}
      <div
        className="relative z-10 flex items-center justify-between gap-3 px-4 h-16 border-b shrink-0"
        style={{ borderColor: 'var(--divider)' }}
      >
        <div className="flex items-center gap-3 min-w-0">
          <img
            src="/icon.png"
            alt="University of Computer Studies (Taungoo) Crest"
            className="w-9 h-9 object-contain shrink-0 drop-shadow-sm"
          />
          <div className="min-w-0">
            <div
              className="text-[16px] font-semibold tracking-[-0.025em] leading-tight truncate"
              style={{ color: 'var(--sidebar-content)' }}
            >
              UniConnect
            </div>
            <div
              className="text-[10px] font-semibold uppercase tracking-[0.08em] truncate mt-0.5"
              style={{ color: 'var(--primary)' }}
            >
              {ROLE_LABELS[role]} Portal
            </div>
          </div>
        </div>

        {onNavigate && (
          <button
            type="button"
            onClick={onNavigate}
            aria-label="Close navigation menu"
            className="lg:hidden inline-flex items-center justify-center w-9 h-9 rounded-full transition-colors cursor-pointer"
            style={{
              background: 'var(--surface-soft)',
              border: '1px solid var(--glass-border)',
              color: 'var(--text)',
            }}
          >
            <Icons.X size={17} />
          </button>
        )}
      </div>

      {/* Navigation Sections — clean hidden/sleek scrollbar */}
      <nav
        className="relative z-10 flex-1 overflow-y-auto scrollbar-hide px-3 py-3 space-y-5"
        aria-label="Workspace navigation"
      >
        {MAIN_NAV[role].map((section: NavItem) => (
          <div key={section.section}>
            <div
              className="text-[10.5px] uppercase tracking-[0.09em] font-semibold px-3 mb-1.5"
              style={{ color: 'var(--text-lighter)' }}
            >
              {section.section}
            </div>
            <div className="space-y-1">
              {section.items.map((item) => {
                const IconComp = iconMap[item.icon] || Icons.Circle;
                const isActive = activePage === item.id;
                const href = item.id === 'dashboard' ? basePath : `${basePath}/${item.id}`;
                const badge = badgeFor(item.id);
                return (
                  <Link
                    key={item.id}
                    href={href}
                    onClick={onNavigate}
                    className={`flex items-center gap-3 w-full px-3.5 py-2.5 rounded-[13px] text-[13.5px] transition-all duration-150 ${
                      isActive ? 'font-semibold' : 'font-medium hover:bg-(--sidebar-hover)'
                    }`}
                    style={{
                      background: isActive ? 'var(--sidebar-active-bg)' : 'transparent',
                      color: isActive ? 'var(--sidebar-active-text)' : 'var(--sidebar-content)',
                      border: isActive ? '1px solid var(--glass-border)' : '1px solid transparent',
                      boxShadow: isActive ? 'var(--shadow-sm)' : 'none',
                    }}
                  >
                    <IconComp
                      size={18}
                      strokeWidth={isActive ? 2.15 : 1.75}
                      style={{ opacity: isActive ? 1 : 0.78 }}
                    />
                    <span className="flex-1 text-left truncate">{item.label}</span>
                    {badge && (
                      <span className="badge badge-error badge-xs font-semibold px-1.5 py-2 rounded-full">
                        {badge}
                      </span>
                    )}
                  </Link>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      {/* Profile Glass Dock */}
      <div
        className="relative z-10 p-2.5 mx-3 mb-3 mt-2 rounded-[16px] flex items-center gap-2.5 shrink-0"
        style={{
          background: 'var(--sidebar-card-bg)',
          border: '1px solid var(--sidebar-card-border)',
          boxShadow: 'var(--shadow-sm)',
          marginBottom: 'max(0.75rem, env(safe-area-inset-bottom, 0px))',
        }}
      >
        <Link
          href={`${basePath}/profile`}
          onClick={onNavigate}
          className="flex items-center gap-2.5 flex-1 min-w-0 rounded-xl p-1 transition-opacity hover:opacity-85"
        >
          <div
            className="w-9 h-9 rounded-full flex items-center justify-center font-semibold text-xs shrink-0"
            style={{
              background: 'linear-gradient(135deg, var(--primary), var(--primary-dark))',
              color: '#ffffff',
            }}
          >
            {session?.initials || 'U'}
          </div>
          <div className="flex-1 min-w-0">
            <div className="text-[13px] font-semibold truncate tracking-[-0.01em]" style={{ color: 'var(--sidebar-content)' }}>
              {session?.name || ROLE_LABELS[role]}
            </div>
            <div className="text-[11px] truncate" style={{ color: 'var(--text-light)' }}>
              {ROLE_LABELS[role]}
            </div>
          </div>
        </Link>
        <button
          onClick={handleLogout}
          className="btn btn-ghost btn-circle btn-sm"
          title="Sign out"
          aria-label="Sign out"
        >
          <Icons.LogOut size={15} style={{ color: 'var(--text-light)' }} />
        </button>
      </div>
    </aside>
  );
}
