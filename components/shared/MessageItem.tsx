'use client';

interface MessageItemProps {
  initials: string;
  color: string;
  name: string;
  preview: string;
  time: string;
  unread?: boolean;
}

export default function MessageItem({ initials, color, name, preview, time, unread }: MessageItemProps) {
  return (
    <div
      className="flex items-center gap-3 px-5 py-3 cursor-pointer transition-colors last:[border-bottom:none] row-hover-divider"
      style={{ borderBottom: '1px solid var(--divider-soft)' }}
    >
      <div
        className={`w-9 h-9 rounded-full bg-gradient-to-br ${color} flex items-center justify-center text-white font-semibold shrink-0 text-[12px]`}
      >
        {initials}
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[13.5px] font-semibold tracking-[-0.01em] truncate" style={{ color: 'var(--text)' }}>
            {name}
          </span>
          <span className="text-[11px] font-medium shrink-0 tabular-nums" style={{ color: 'var(--text-lighter)' }}>
            {time}
          </span>
        </div>
        <div
          className="mt-0.5 text-[12.5px] truncate"
          style={{ color: 'var(--text-light)' }}
        >
          {preview}
        </div>
      </div>
      {unread && (
        <div
          className="w-2 h-2 rounded-full shrink-0"
          style={{ backgroundColor: 'var(--primary)' }}
        />
      )}
    </div>
  );
}
