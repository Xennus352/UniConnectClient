'use client';

import { useRef, useCallback, useEffect } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import Sidebar from './Sidebar';
import Navbar from './Navbar';
import MobileBottomNav from './MobileBottomNav';
import RealtimeAlerts from './RealtimeAlerts';
import { useSession } from './session';
import { MAIN_NAV, type UserRole } from './constants';

interface PageLayoutProps {
  role: UserRole;
  children: React.ReactNode;
}

export default function PageLayout({ role, children }: PageLayoutProps) {
  const drawerRef = useRef<HTMLInputElement>(null);
  const router = useRouter();
  const pathname = usePathname();
  const { user, loading } = useSession();

  const basePath = `/${role}`;
  const defaultPage = MAIN_NAV[role][0]?.items[0]?.id ?? 'feed';

  useEffect(() => {
    if (loading) return;
    if (!user || user.role !== role) {
      router.replace('/');
    }
  }, [user, role, router, loading]);

  const activePage =
    pathname === basePath ? defaultPage : pathname.split('/').pop() || defaultPage;

  const toggleDrawer = useCallback(() => {
    if (drawerRef.current) drawerRef.current.checked = !drawerRef.current.checked;
  }, []);

  const closeDrawer = useCallback(() => {
    if (drawerRef.current) drawerRef.current.checked = false;
  }, []);

  if (loading || !user || user.role !== role) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <span className="loading loading-spinner loading-lg text-primary" />
      </div>
    );
  }

  return (
    <div className="drawer lg:drawer-open">
      <input
        id="layout-drawer"
        type="checkbox"
        className="drawer-toggle"
        ref={drawerRef}
        defaultChecked={false}
      />
      <div className="drawer-content flex flex-col h-[100dvh] overflow-hidden">
        <RealtimeAlerts />
        <Navbar onMenuToggle={toggleDrawer} basePath={basePath} />
        <main className="flex-1 min-h-0 overflow-y-auto px-3 pb-3 pt-2.5 sm:px-5 lg:px-6 lg:pb-8 lg:pt-4">
          <div key={pathname} className="page-transition-enter max-w-[1320px] mx-auto h-full">
            {children}
          </div>
        </main>
        <MobileBottomNav
          role={role}
          basePath={basePath}
          activePage={activePage}
          onOpenMenu={toggleDrawer}
        />
      </div>
      <div className="drawer-side z-50 lg:p-3 lg:pr-0">
        <label
          htmlFor="layout-drawer"
          aria-label="close sidebar"
          className="drawer-overlay bg-slate-950/45! backdrop-blur-sm!"
        />
        <Sidebar
          basePath={basePath}
          activePage={activePage}
          role={role}
          onNavigate={closeDrawer}
        />
      </div>
    </div>
  );
}
