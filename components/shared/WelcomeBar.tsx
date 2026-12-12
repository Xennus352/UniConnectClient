'use client';

import { useEffect, useState } from 'react';

interface WelcomeBarProps {
  name: string;
  subtitle?: string;
}

function getGreeting(): string {
  const h = new Date().getHours();
  if (h >= 5 && h < 12) return 'Good morning';
  if (h >= 12 && h < 17) return 'Good afternoon';
  if (h >= 17 && h < 21) return 'Good evening';
  return 'Good night';
}

function formatTime(d: Date): string {
  return d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
}

export default function WelcomeBar({ name, subtitle }: WelcomeBarProps) {
  const [now, setNow] = useState(new Date());

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);

  const day = now.getDate();
  const month = now.toLocaleString('default', { month: 'long' });
  const year = now.getFullYear();
  const time = formatTime(now);
  const greeting = getGreeting();

  return (
    <div
      className="liquid-glass-elevated relative overflow-hidden flex items-start sm:items-center justify-between flex-col sm:flex-row gap-4 p-6 lg:p-7 mb-6"
      style={{
        borderRadius: 'var(--radius-xl)',
        color: 'var(--text)',
      }}
    >
      <div
        className="pointer-events-none absolute inset-0 opacity-65"
        style={{ background: 'var(--glass-highlight)' }}
      />
      <div className="relative z-10">
        <div
          className="text-[11px] font-semibold uppercase tracking-[0.09em] mb-1.5"
          style={{ color: 'var(--primary)' }}
        >
          University of Computer Studies (Taungoo)
        </div>
        <h1 className="text-[24px] sm:text-[28px] font-semibold tracking-[-0.03em] leading-tight m-0">
          {greeting}, {name}
        </h1>
        {subtitle && (
          <p className="mt-1.5 text-[14px] font-normal" style={{ color: 'var(--text-light)' }}>
            {subtitle}
          </p>
        )}
      </div>

      <div
        className="relative z-10 sm:text-right shrink-0 px-4 py-2.5 rounded-[16px]"
        style={{
          background: 'var(--surface-soft)',
          border: '1px solid var(--glass-border)',
        }}
      >
        <div className="text-[30px] font-semibold leading-none tracking-[-0.04em] tabular-nums">
          {day}
        </div>
        <div className="text-[12px] font-medium mt-1.5 tabular-nums" style={{ color: 'var(--text-light)' }}>
          {month} {year} &middot; {time}
        </div>
      </div>
    </div>
  );
}
