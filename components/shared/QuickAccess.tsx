'use client';

import { FileText, ClipboardCheck, CalendarDays } from 'lucide-react';

export default function QuickAccess({ role }: { role?: string }) {
  const items = [
    { icon: FileText, label: 'Exam Results', roles: ['admin', 'student-affair'] },
    { icon: ClipboardCheck, label: 'Roll Call', roles: null },
    { icon: CalendarDays, label: 'Timetable', roles: null },
  ].filter((item) => !item.roles || item.roles.includes(role ?? ''));

  return (
    <div className="grid grid-cols-2 gap-2.5">
      {items.map((item) => (
        <div
          key={item.label}
          className="text-center cursor-pointer transition-all duration-150 p-3.5 rounded-[12px] hover:-translate-y-0.5 hover:border-primary/40"
          style={{
            background: 'var(--surface-soft)',
            border: '1px solid var(--surface-border)',
          }}
        >
          <div className="mb-1.5 flex justify-center" style={{ color: 'var(--primary)' }}>
            <item.icon size={19} strokeWidth={1.8} />
          </div>
          <span className="block text-[12px] font-semibold tracking-[-0.01em]" style={{ color: 'var(--text)' }}>
            {item.label}
          </span>
        </div>
      ))}
    </div>
  );
}
