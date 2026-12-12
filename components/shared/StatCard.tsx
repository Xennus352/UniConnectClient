'use client';

import type { ReactNode } from 'react';

interface StatCardProps {
  icon: ReactNode;
  iconBgClass?: string;
  value: string | number;
  label: string;
  trend?: string;
  extra?: string;
}

export default function StatCard({ icon, iconBgClass = '', value, label, trend, extra }: StatCardProps) {
  return (
    <div
      className="liquid-glass-card relative overflow-hidden p-5 transition-all duration-200 hover:-translate-y-0.5"
      style={{ borderRadius: 'var(--radius-lg)' }}
    >
      <div
        className="pointer-events-none absolute inset-x-0 top-0 h-16 opacity-50"
        style={{ background: 'var(--glass-highlight)' }}
      />
      <div className="relative z-10">
        <div className="flex items-center justify-between mb-4">
          <div
            className={`w-10 h-10 rounded-[12px] flex items-center justify-center text-base ${iconBgClass}`}
            style={{ border: '1px solid var(--glass-border)' }}
          >
            {icon}
          </div>
          {trend && (
            <span
              className="text-[11px] font-semibold px-2.5 py-0.5 rounded-full"
              style={{ color: 'var(--success)', backgroundColor: 'var(--tag-event-bg)' }}
            >
              {trend}
            </span>
          )}
        </div>
        <div
          className="text-[28px] font-semibold leading-none tracking-[-0.03em] tabular-nums"
          style={{ color: 'var(--text)' }}
        >
          {value}
        </div>
        <div className="mt-2 text-[13px] font-medium" style={{ color: 'var(--text-light)' }}>
          {label}
        </div>
        {extra && (
          <div className="mt-1 text-[12px]" style={{ color: 'var(--text-lighter)' }}>
            {extra}
          </div>
        )}
      </div>
    </div>
  );
}
