'use client';

import { useEffect, useState } from 'react';
import { Toaster as SonnerToaster } from 'sonner';

export default function Toaster() {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');

  useEffect(() => {
    const update = () =>
      setTheme(document.documentElement.dataset.theme === 'ocean-dark' ? 'dark' : 'light');
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  return (
    <SonnerToaster
      theme={theme}
      richColors
      closeButton
      position="top-center"
      toastOptions={{
        style: {
          background: 'var(--sidebar-drawer-bg)',
          backdropFilter: 'saturate(200%) blur(26px)',
          WebkitBackdropFilter: 'saturate(200%) blur(26px)',
          border: '1px solid var(--glass-border)',
          borderRadius: '18px',
          boxShadow: 'var(--shadow-lg)',
          color: 'var(--text)',
        },
      }}
    />
  );
}
