'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Menu, Search, Bell, Settings } from 'lucide-react';
import SearchModal from './SearchModal';
import ThemeToggle from './ThemeToggle';
import { LanguageToggle } from './LanguageProvider';
import { useNotifications } from '@/lib/hooks';
import { useSession } from './session';

interface NavbarProps {
  onMenuToggle: () => void;
  basePath: string;
}

export default function Navbar({ onMenuToggle, basePath }: NavbarProps) {
  const [showSearch, setShowSearch] = useState(false);

  const { user: session } = useSession();
  const me = session?.email ?? '';
  const myRole = session?.role ?? '';
  const { notifications } = useNotifications(me, myRole);
  const unreadCount = (notifications ?? []).filter((n) => !n.read).length;

  return (
    <div className="shrink-0 sticky top-0 z-30 px-3 pt-2.5 lg:px-6 lg:pt-3">
      <header
        className="liquid-glass-elevated h-14 sm:h-15 rounded-[20px] flex items-center justify-between gap-2 sm:gap-3 px-2.5 sm:px-5"
        style={{ background: 'var(--nav-bg)' }}
      >
        <div className="flex items-center gap-1.5 sm:gap-2.5 flex-1 min-w-0">
          <button
            onClick={onMenuToggle}
            className="btn btn-ghost btn-circle w-9 h-9 min-h-0 shrink-0 lg:hidden"
            aria-label="Open navigation menu"
            style={{ color: 'var(--text)' }}
          >
            <Menu size={19} strokeWidth={1.8} />
          </button>

          <button
            onClick={() => setShowSearch(true)}
            className="flex items-center gap-2 px-3 sm:px-4 h-9 sm:h-10 rounded-full flex-1 min-w-0 max-w-[380px] overflow-hidden transition-all duration-150 cursor-pointer text-left hover:border-primary/50"
            style={{
              background: 'var(--surface-soft)',
              border: '1px solid var(--glass-border)',
              color: 'var(--text-light)',
              fontSize: 13.5,
            }}
          >
            <Search size={15} strokeWidth={1.8} className="shrink-0 opacity-75" />
            <span className="truncate font-normal sm:hidden">Search...</span>
            <span className="truncate font-normal hidden sm:inline">Search people, posts, courses...</span>
          </button>
        </div>

        <SearchModal open={showSearch} onClose={() => setShowSearch(false)} />

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <Link
            href={`${basePath}/notifications`}
            aria-label="Notifications"
            className="relative flex items-center justify-center w-8 h-8 sm:w-9 sm:h-9 rounded-full transition-all duration-150 hover:-translate-y-0.5 shrink-0"
            style={{
              border: '1px solid var(--glass-border)',
              color: 'var(--text)',
              background: 'var(--surface-soft)',
            }}
          >
            <Bell size={16} strokeWidth={1.8} className={unreadCount > 0 ? 'bell-shake' : undefined} />
            {unreadCount > 0 && (
              <span
                className="absolute -top-1 -right-1 min-w-[17px] h-[17px] px-1 rounded-full bg-error text-error-content text-[10px] font-bold flex items-center justify-center leading-none"
                style={{ border: '2px solid var(--surface-solid)' }}
              >
                {unreadCount > 99 ? '99+' : unreadCount}
              </span>
            )}
          </Link>

          <Link
            href={`${basePath}/settings`}
            aria-label="Settings"
            className="flex items-center justify-center w-8 h-8 sm:w-9 sm:h-9 rounded-full transition-all duration-150 hover:-translate-y-0.5 shrink-0"
            style={{
              border: '1px solid var(--glass-border)',
              color: 'var(--text)',
              background: 'var(--surface-soft)',
            }}
          >
            <Settings size={16} strokeWidth={1.8} />
          </Link>

          <LanguageToggle />

          <div
            className="flex items-center justify-center w-8 h-8 sm:w-9 sm:h-9 rounded-full transition-all duration-150 hover:-translate-y-0.5 shrink-0"
            style={{
              border: '1px solid var(--glass-border)',
              background: 'var(--surface-soft)',
            }}
          >
            <ThemeToggle />
          </div>
        </div>
      </header>
    </div>
  );
}
