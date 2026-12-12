'use client';

interface EventItemProps {
  day: string;
  month: string;
  title: string;
  description: string;
  action: string;
}

export default function EventItem({ day, month, title, description, action }: EventItemProps) {
  return (
    <div
      className="flex items-center gap-3.5 px-5 py-3.5 cursor-pointer transition-colors last:[border-bottom:none] row-hover-soft"
      style={{ borderBottom: '1px solid var(--divider)' }}
    >
      <div
        className="w-12 h-12 flex flex-col items-center justify-center shrink-0 rounded-[12px]"
        style={{
          background: 'var(--surface-soft)',
          border: '1px solid var(--surface-border)',
        }}
      >
        <div className="text-[17px] font-semibold leading-none tabular-nums" style={{ color: 'var(--primary)' }}>
          {day}
        </div>
        <div
          className="mt-1 text-[10px] font-semibold uppercase tracking-[0.06em]"
          style={{ color: 'var(--text-light)' }}
        >
          {month}
        </div>
      </div>
      <div className="flex-1 min-w-0">
        <h4 className="text-[14px] font-semibold tracking-[-0.01em] m-0 truncate" style={{ color: 'var(--text)' }}>
          {title}
        </h4>
        <p className="mt-0.5 text-[12.5px] truncate" style={{ color: 'var(--text-light)' }}>
          {description}
        </p>
      </div>
      <button
        className="btn btn-primary btn-sm rounded-full px-4 shrink-0"
      >
        {action}
      </button>
    </div>
  );
}
