'use client';

import { motion } from 'framer-motion';
import {
  AlertTriangle,
  Bell,
  Building2,
  Calendar,
  CalendarCheck,
  Check,
  CheckCheck,
  Crown,
  Database,
  Heart,
  Lock,
  Megaphone,
  MessageCircle,
  Search,
  Send,
  Share2,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { STORY_BRAND, type LandingLang } from './storyContent';

/** Recognizable brand SVG icons for Messenger, Telegram, and Viber */
function MessengerIcon() {
  return (
    <svg viewBox="0 0 24 24" className="w-4 h-4 shrink-0" aria-hidden="true">
      <defs>
        <linearGradient id="msgGrad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#00c6ff" />
          <stop offset="100%" stopColor="#0068ff" />
        </linearGradient>
      </defs>
      <path
        fill="url(#msgGrad)"
        d="M12 2C6.48 2 2 6.14 2 11.25c0 2.91 1.45 5.5 3.72 7.2V22l3.4-1.87c.91.25 1.88.39 2.88.39 5.52 0 10-4.14 10-9.27S17.52 2 12 2z"
      />
      <path
        fill="#ffffff"
        d="M13 14.3l-2.55-2.72-4.97 2.72 5.47-5.8 2.61 2.72 4.91-2.72-5.47 5.8z"
      />
    </svg>
  );
}

function TelegramIcon() {
  return (
    <svg viewBox="0 0 24 24" className="w-4 h-4 shrink-0" aria-hidden="true">
      <circle cx="12" cy="12" r="10" fill="#26A5E4" />
      <path
        fill="#ffffff"
        d="M16.9 7.6l-1.8 8.5c-.14.6-.5.75-1.01.47l-2.79-2.06-1.35 1.3c-.15.15-.27.27-.56.27l.2-2.85 5.18-4.68c.23-.2-.05-.31-.35-.11l-6.4 4.03-2.76-.86c-.6-.19-.61-.6.13-.89l10.78-4.15c.5-.18.94.12.73.93z"
      />
    </svg>
  );
}

function ViberIcon() {
  return (
    <svg viewBox="0 0 24 24" className="w-4 h-4 shrink-0" aria-hidden="true">
      <path
        fill="#7360F2"
        d="M12 2C6.75 2 2.5 5.88 2.5 10.67c0 2.74 1.4 5.18 3.58 6.77V21.5l3.36-1.84c.82.22 1.67.34 2.56.34 5.25 0 9.5-3.88 9.5-8.67S17.25 2 12 2z"
      />
      <path
        fill="#ffffff"
        d="M15.4 13.7c-.24-.14-1.4-.69-1.62-.77-.22-.08-.38-.12-.54.12-.16.24-.62.77-.76.93-.14.16-.28.18-.52.06-.24-.12-1.02-.38-1.94-1.2-.72-.64-1.2-1.43-1.34-1.67-.14-.24-.01-.37.11-.49.11-.11.24-.28.36-.42.12-.14.16-.24.24-.4.08-.16.04-.3-.02-.42-.06-.12-.54-1.3-.74-1.78-.2-.47-.4-.4-.54-.41h-.46c-.16 0-.42.06-.64.3-.22.24-.84.82-.84 2s.86 2.32.98 2.48c.12.16 1.7 2.6 4.12 3.64.58.25 1.03.4 1.38.51.58.18 1.11.16 1.53.1.47-.07 1.4-.57 1.6-1.12.2-.55.2-1.02.14-1.12-.06-.1-.22-.16-.46-.3z"
      />
    </svg>
  );
}

/**
 * Connected Before -> Unified Data Flow -> UniConnect Hub animated SVG diagram.
 * Desktop: side-by-side connected Liquid Glass panels with glowing center bridge.
 * Mobile: cleanly stacked with vertical bridge pill.
 */
export function UnifiedComparisonFlow({ lang }: { lang: LandingLang }) {
  const modules = [
    { icon: Calendar, en: 'Timetable', my: 'အချိန်ဇယား', color: '#0284c7' },
    { icon: Check, en: 'Roll Call', my: 'တက်ရောက်မှု', color: '#16a34a' },
    { icon: Lock, en: 'Results', my: 'ရလဒ်များ', color: '#d97706' },
    { icon: MessageCircle, en: 'Chat', my: 'ဆက်သွယ်မှု', color: '#6366f1' },
  ];

  return (
    <div className="relative grid grid-cols-1 lg:grid-cols-2 gap-5 lg:gap-4 items-stretch">
      {/* LEFT PANEL — Before: Scattered Apps with converging animated SVG curves */}
      <div className="liquid-glass-card rounded-[26px] p-6 sm:p-7 relative overflow-hidden flex flex-col justify-between min-h-[270px]">
        <div className="flex items-center justify-between mb-4 relative z-10">
          <span
            className="text-[12px] font-bold uppercase tracking-[0.07em]"
            style={{ color: 'var(--error)' }}
          >
            {lang === 'my' ? 'ယခင် · ရှုပ်ထွေးနေသော APP များ' : 'BEFORE · SCATTERED APPS'}
          </span>
          <span className="text-[18px]">😵</span>
        </div>

        {/* Animated converging flow curves (desktop) */}
        <svg
          viewBox="0 0 500 180"
          className="hidden lg:block pointer-events-none absolute inset-0 w-full h-full"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id="chaosLine1" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.15" />
              <stop offset="100%" stopColor="#22d3ee" stopOpacity="0.85" />
            </linearGradient>
            <linearGradient id="chaosLine2" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#818cf8" stopOpacity="0.2" />
              <stop offset="100%" stopColor="#22d3ee" stopOpacity="0.85" />
            </linearGradient>
          </defs>
          {/* Upper curve */}
          <motion.path
            d="M 285 48 C 365 48, 410 92, 500 94"
            fill="none"
            stroke="url(#chaosLine1)"
            strokeWidth="1.8"
            strokeDasharray="6 6"
            animate={{ strokeDashoffset: [24, 0] }}
            transition={{ duration: 1.8, repeat: Infinity, ease: 'linear' }}
          />
          {/* Middle curve */}
          <motion.path
            d="M 295 88 C 375 88, 420 94, 500 94"
            fill="none"
            stroke="url(#chaosLine2)"
            strokeWidth="1.8"
            strokeDasharray="5 5"
            animate={{ strokeDashoffset: [20, 0] }}
            transition={{ duration: 1.5, repeat: Infinity, ease: 'linear' }}
          />
          {/* Lower curve */}
          <motion.path
            d="M 270 148 C 360 148, 415 96, 500 94"
            fill="none"
            stroke="url(#chaosLine1)"
            strokeWidth="1.8"
            strokeDasharray="6 6"
            animate={{ strokeDashoffset: [24, 0] }}
            transition={{ duration: 2.1, repeat: Infinity, ease: 'linear' }}
          />
          <circle cx="285" cy="48" r="3.5" fill="#38bdf8" opacity="0.7" />
          <circle cx="270" cy="148" r="3.5" fill="#818cf8" opacity="0.7" />
        </svg>

        {/* Scattered App Pills */}
        <div className="relative z-10 flex flex-col items-center lg:items-start gap-3.5 my-auto lg:pr-16">
          <div className="flex flex-wrap items-center justify-center lg:justify-start gap-3">
            {[
              { name: 'Messenger', Icon: MessengerIcon, textColor: '#0068ff', badge: '99+', y: -4 },
              { name: 'Telegram', Icon: TelegramIcon, textColor: '#0284c7', badge: '47', y: 6 },
              { name: 'Viber', Icon: ViberIcon, textColor: '#7360F2', badge: '23', y: -2 },
            ].map((app, idx) => (
              <motion.div
                key={app.name}
                animate={{ y: [app.y, app.y + (idx % 2 === 0 ? -4 : 4), app.y] }}
                transition={{ duration: 2.8 + idx * 0.4, repeat: Infinity, ease: 'easeInOut' }}
                className="relative px-3.5 py-2 rounded-[14px] flex items-center gap-2 text-[12.5px] font-semibold"
                style={{
                  background: 'var(--surface-soft)',
                  border: '1px solid var(--glass-border)',
                  boxShadow: 'var(--shadow-sm)',
                  color: 'var(--text)',
                }}
              >
                <app.Icon />
                <span style={{ color: app.textColor }}>{app.name}</span>
                <span className="absolute -top-2 -right-2 px-1.5 py-0.5 rounded-full text-[9.5px] font-bold bg-error text-white shadow-sm">
                  {app.badge}
                </span>
              </motion.div>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-center lg:justify-start gap-2 mt-1">
            <span
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-semibold"
              style={{ background: 'rgba(220,38,38,0.11)', color: 'var(--error)' }}
            >
              <AlertTriangle size={12} /> {lang === 'my' ? 'ကြေညာချက် လွတ်ခြင်း' : 'Missed Notices'}
            </span>
            <span
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-semibold"
              style={{ background: 'rgba(220,38,38,0.11)', color: 'var(--error)' }}
            >
              <AlertTriangle size={12} /> {lang === 'my' ? 'အချိန်ဇယား တိုက်ခြင်း' : 'Clashing Schedules'}
            </span>
          </div>
        </div>
      </div>

      {/* CENTER BRIDGE — Glowing Unified Data Flow Hub (overlays seam on desktop, sits between on mobile) */}
      <div className="flex lg:hidden items-center justify-center -my-2 z-20">
        <div
          className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full text-[11px] font-semibold"
          style={{
            background: 'var(--sidebar-drawer-bg)',
            border: '1px solid var(--glass-border)',
            boxShadow: 'var(--shadow-md)',
            color: 'var(--primary)',
          }}
        >
          <span className="w-2 h-2 rounded-full bg-cyan-400 animate-pulse" />
          <span>{lang === 'my' ? 'စနစ်တစ်ခုတည်းအဖြစ် ချိတ်ဆက်မှု' : 'Unified Data Flow'}</span>
        </div>
      </div>

      <div className="hidden lg:flex flex-col items-center justify-center gap-2.5 pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-20">
        <div
          className="px-3.5 py-1.5 rounded-full text-[11px] font-semibold whitespace-nowrap"
          style={{
            background: 'var(--sidebar-drawer-bg)',
            border: '1px solid var(--glass-border)',
            boxShadow: 'var(--shadow-md)',
            color: 'var(--text)',
          }}
        >
          {lang === 'my' ? 'စနစ်တစ်ခုတည်းအဖြစ် ချိတ်ဆက်မှု' : 'One Unified Connection'}
        </div>

        <motion.div
          animate={{ scale: [1, 1.25, 1] }}
          transition={{ duration: 2.2, repeat: Infinity, ease: 'easeInOut' }}
          className="w-4 h-4 rounded-full flex items-center justify-center"
          style={{
            background: 'rgba(34, 211, 238, 0.28)',
            boxShadow: '0 0 18px rgba(34, 211, 238, 0.75)',
          }}
        >
          <span className="w-2 h-2 rounded-full bg-cyan-400" />
        </motion.div>

        <div
          className="px-3 py-1 rounded-full text-[10.5px] font-medium whitespace-nowrap"
          style={{
            background: 'var(--sidebar-drawer-bg)',
            border: '1px solid var(--glass-border)',
            boxShadow: 'var(--shadow-sm)',
            color: 'var(--text-light)',
          }}
        >
          Unified Data Flow
        </div>
      </div>

      {/* RIGHT PANEL — With UniConnect: Orthogonal Circuit Hub */}
      <div
        className="liquid-glass-elevated rounded-[26px] p-6 sm:p-7 relative overflow-hidden flex flex-col justify-between min-h-[270px]"
        style={{
          border: '1.5px solid color-mix(in srgb, #38bdf8 48%, var(--glass-border))',
          boxShadow:
            '0 14px 44px color-mix(in srgb, var(--primary) 16%, transparent), inset 0 1.5px 0 rgba(255,255,255,0.65)',
        }}
      >
        <div className="flex items-center justify-between mb-3 relative z-10">
          <span
            className="text-[12px] font-bold uppercase tracking-[0.07em]"
            style={{ color: 'var(--primary)' }}
          >
            {lang === 'my' ? 'UNICONNECT · တစ်ခုတည်းသော စနစ်' : 'UNICONNECT · ONE HUB'}
          </span>
          <span
            className="inline-flex items-center justify-center w-8 h-8 rounded-full"
            style={{
              background: 'rgba(234, 179, 8, 0.16)',
              border: '1px solid rgba(234, 179, 8, 0.35)',
              color: '#eab308',
            }}
            aria-label="Unified Hub Crown"
          >
            <Crown size={16} strokeWidth={2.2} />
          </span>
        </div>

        <div className="relative z-10 flex flex-col items-center my-auto">
          {/* Crest Medallion + Orthogonal Animated Circuit Lines */}
          <div className="relative w-full flex flex-col items-center">
            <motion.div
              animate={{ scale: [1, 1.04, 1] }}
              transition={{ duration: 3, repeat: Infinity, ease: 'easeInOut' }}
              className="relative z-10 w-14 h-14 rounded-2xl flex items-center justify-center p-2"
              style={{
                background: 'var(--sidebar-drawer-bg)',
                border: '1px solid var(--glass-border)',
                boxShadow: '0 8px 24px color-mix(in srgb, var(--primary) 26%, transparent)',
              }}
            >
              <img
                src={STORY_BRAND.crestPath}
                alt="UniConnect Crest"
                className="w-full h-full object-contain"
              />
            </motion.div>

            {/* Orthogonal Branch Circuit SVG connecting Crest -> 4 Module Cards */}
            <svg
              viewBox="0 0 480 44"
              className="w-full h-11 overflow-visible hidden sm:block"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              {/* Outer left branch -> Timetable */}
              <motion.path
                d="M 218 0 H 72 Q 60 0 60 12 V 44"
                fill="none"
                stroke="#38bdf8"
                strokeWidth="1.7"
                strokeOpacity="0.65"
                strokeDasharray="5 5"
                animate={{ strokeDashoffset: [20, 0] }}
                transition={{ duration: 1.8, repeat: Infinity, ease: 'linear' }}
              />
              {/* Inner left branch -> Roll Call */}
              <motion.path
                d="M 224 10 H 192 Q 180 10 180 22 V 44"
                fill="none"
                stroke="#22d3ee"
                strokeWidth="1.7"
                strokeOpacity="0.65"
                strokeDasharray="5 5"
                animate={{ strokeDashoffset: [20, 0] }}
                transition={{ duration: 1.6, repeat: Infinity, ease: 'linear' }}
              />
              {/* Inner right branch -> Results */}
              <motion.path
                d="M 256 10 H 288 Q 300 10 300 22 V 44"
                fill="none"
                stroke="#60a5fa"
                strokeWidth="1.7"
                strokeOpacity="0.65"
                strokeDasharray="5 5"
                animate={{ strokeDashoffset: [20, 0] }}
                transition={{ duration: 1.6, repeat: Infinity, ease: 'linear' }}
              />
              {/* Outer right branch -> Chat */}
              <motion.path
                d="M 262 0 H 408 Q 420 0 420 12 V 44"
                fill="none"
                stroke="#818cf8"
                strokeWidth="1.7"
                strokeOpacity="0.65"
                strokeDasharray="5 5"
                animate={{ strokeDashoffset: [20, 0] }}
                transition={{ duration: 1.8, repeat: Infinity, ease: 'linear' }}
              />
              {/* Endpoint connector dots */}
              <circle cx="60" cy="43" r="3" fill="#38bdf8" />
              <circle cx="180" cy="43" r="3" fill="#22d3ee" />
              <circle cx="300" cy="43" r="3" fill="#60a5fa" />
              <circle cx="420" cy="43" r="3" fill="#818cf8" />
            </svg>
          </div>

          {/* 4 Connected Module Tiles with Bilingual Sublabels */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 w-full mt-3 sm:mt-0">
            {modules.map((m) => {
              const Icon = m.icon;
              return (
                <div
                  key={m.en}
                  className="rounded-[14px] px-2.5 py-2.5 text-center transition-transform duration-150 hover:-translate-y-0.5"
                  style={{
                    background: 'var(--surface-soft)',
                    border: '1px solid var(--glass-border)',
                    boxShadow: 'var(--shadow-sm)',
                  }}
                >
                  <div className="flex items-center justify-center gap-1.5 text-[12px] font-semibold" style={{ color: 'var(--text)' }}>
                    <Icon size={13} style={{ color: m.color }} className="shrink-0" />
                    <span className="truncate">{m.en}</span>
                  </div>
                  <div
                    className="text-[10.5px] mt-0.5 truncate"
                    style={{ color: 'var(--text-light)' }}
                  >
                    {m.my}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Visual "Chaos vs. Unified" diagram — understandable in 2 seconds with zero reading */
export function ChaosVisual() {
  const scattered = [
    { label: 'Messenger', color: '#3b82f6', x: -6, y: 0, rot: -6, badge: '99+' },
    { label: 'Telegram', color: '#0ea5e9', x: 8, y: 6, rot: 5, badge: '47' },
    { label: 'Viber', color: '#8b5cf6', x: -4, y: -4, rot: -4, badge: '23' },
  ];

  return (
    <div className="flex flex-col items-center justify-center gap-3 py-3">
      <div className="flex flex-wrap items-center justify-center gap-3">
        {scattered.map((app, i) => (
          <motion.div
            key={app.label}
            animate={{ y: [0, i % 2 === 0 ? -5 : 5, 0] }}
            transition={{ duration: 2.6 + i * 0.4, repeat: Infinity, ease: 'easeInOut' }}
            className="relative px-3.5 py-2 rounded-[14px] flex items-center gap-2 text-[12px] font-semibold"
            style={{
              transform: `rotate(${app.rot}deg)`,
              background: 'var(--surface-soft)',
              border: '1px solid var(--glass-border)',
              color: 'var(--text)',
            }}
          >
            <span className="w-2.5 h-2.5 rounded-full" style={{ background: app.color }} />
            <span>{app.label}</span>
            <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-bold bg-error text-white">
              {app.badge}
            </span>
          </motion.div>
        ))}
      </div>

      <div className="flex flex-wrap items-center justify-center gap-2 mt-1">
        <span
          className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-semibold"
          style={{ background: 'rgba(220,38,38,0.12)', color: 'var(--error)' }}
        >
          <AlertTriangle size={12} /> Missed Notices
        </span>
        <span
          className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-semibold"
          style={{ background: 'rgba(220,38,38,0.12)', color: 'var(--error)' }}
        >
          <AlertTriangle size={12} /> Clashing Schedules
        </span>
      </div>
    </div>
  );
}

export function UnifiedVisual() {
  const chips = [
    { icon: Calendar, label: 'Timetable', color: '#0284c7' },
    { icon: Check, label: 'Roll Call', color: '#16a34a' },
    { icon: Lock, label: 'Results', color: '#d97706' },
    { icon: MessageCircle, label: 'Chat', color: '#2563eb' },
  ];

  return (
    <div className="flex flex-col items-center justify-center gap-3.5 py-3">
      <motion.div
        animate={{ scale: [1, 1.05, 1] }}
        transition={{ duration: 3, repeat: Infinity, ease: 'easeInOut' }}
        className="w-14 h-14 rounded-2xl flex items-center justify-center p-2"
        style={{
          background: 'var(--glass-bg)',
          border: '1px solid var(--glass-border)',
          boxShadow: '0 8px 24px color-mix(in srgb, var(--primary) 24%, transparent)',
        }}
      >
        <img src={STORY_BRAND.crestPath} alt="UniConnect" className="w-full h-full object-contain" />
      </motion.div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 w-full">
        {chips.map((c) => {
          const Icon = c.icon;
          return (
            <div
              key={c.label}
              className="flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-[12px] text-[11.5px] font-semibold"
              style={{
                background: 'var(--surface-soft)',
                border: '1px solid var(--glass-border)',
                color: 'var(--text)',
              }}
            >
              <Icon size={13} style={{ color: c.color }} />
              <span>{c.label}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Visual mini-UI illustration for each feature card (no reading required!) */
export function FeatureMiniScene({ pillarId, index }: { pillarId: string; index: number }) {
  // 01. ACADEMIC MANAGEMENT
  if (pillarId === 'academic' && index === 0) {
    // Mini Color-Coded Conflict-Free Timetable Grid
    const cells = [
      '#38bdf8', '#818cf8', '#34d399', '#fbbf24', '#38bdf8',
      '#60a5fa', '#34d399', '#38bdf8', '#a78bfa', '#34d399',
    ];
    return (
      <div className="rounded-[14px] p-3 mb-4" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}>
        <div className="flex items-center justify-between mb-2">
          <span className="text-[10px] font-bold uppercase tracking-wider" style={{ color: 'var(--text-light)' }}>Mon – Fri</span>
          <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full" style={{ background: 'var(--tag-event-bg)', color: 'var(--tag-event-text)' }}>
            <Check size={10} /> 0 Clashes
          </span>
        </div>
        <div className="grid grid-cols-5 gap-1.5">
          {cells.map((bg, i) => (
            <motion.div
              key={i}
              initial={{ scale: 0.85, opacity: 0.7 }}
              animate={{ scale: 1, opacity: 1 }}
              transition={{ delay: i * 0.04, duration: 0.3 }}
              className="h-5 rounded-[6px]"
              style={{ background: bg, opacity: 0.78 }}
            />
          ))}
        </div>
      </div>
    );
  }

  if (pillarId === 'academic' && index === 1) {
    // Live Roll Call Attendance Bar
    return (
      <div className="rounded-[14px] p-3 mb-4" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}>
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-success animate-pulse" />
            <span className="text-[11px] font-semibold" style={{ color: 'var(--text)' }}>Live Roll Call</span>
          </div>
          <span className="text-[13px] font-bold tabular-nums" style={{ color: 'var(--success)' }}>94%</span>
        </div>
        <div className="h-2.5 w-full rounded-full overflow-hidden mb-2" style={{ background: 'var(--divider)' }}>
          <motion.div
            initial={{ width: '20%' }}
            whileInView={{ width: '94%' }}
            transition={{ duration: 0.9, ease: 'easeOut' }}
            className="h-full rounded-full"
            style={{ background: 'linear-gradient(90deg, #22c55e, #38bdf8)' }}
          />
        </div>
        <div className="flex items-center gap-1.5">
          {['A', 'B', 'C', 'D'].map((s) => (
            <span key={s} className="w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold text-white bg-success">
              ✓
            </span>
          ))}
          <span className="text-[10.5px] ml-auto font-medium" style={{ color: 'var(--text-light)' }}>Auto %</span>
        </div>
      </div>
    );
  }

  if (pillarId === 'academic' && index === 2) {
    // Private Exam Result Envelope
    return (
      <div className="rounded-[14px] p-3 mb-4 flex items-center justify-between gap-3" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}>
        <div className="flex items-center gap-2.5">
          <div className="w-10 h-10 rounded-xl flex items-center justify-center" style={{ background: 'var(--tag-lost-bg)', color: 'var(--tag-lost-text)' }}>
            <Lock size={18} />
          </div>
          <div>
            <div className="text-[11.5px] font-bold" style={{ color: 'var(--text)' }}>4th Year Batch</div>
            <div className="text-[10px]" style={{ color: 'var(--text-light)' }}>Private · Only You</div>
          </div>
        </div>
        <span className="px-2.5 py-1 rounded-full text-[11px] font-extrabold" style={{ background: 'var(--tag-event-bg)', color: 'var(--tag-event-text)' }}>
          PASS ✓
        </span>
      </div>
    );
  }

  // 02. COMMUNICATION SYSTEM
  if (pillarId === 'communication' && index === 0) {
    return (
      <div className="rounded-[14px] p-3 mb-4 space-y-1.5" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}>
        <div className="inline-flex items-center px-3 py-1 rounded-[14px] rounded-bl-[4px] text-[11px]" style={{ background: 'var(--surface-soft)', color: 'var(--text)' }}>
          Lab starts at 1 PM?
        </div>
        <div className="flex justify-end">
          <div className="inline-flex items-center gap-1 px-3 py-1 rounded-[14px] rounded-br-[4px] text-[11px] text-white" style={{ background: 'linear-gradient(135deg, #0071e3, #38bdf8)' }}>
            Yes, Room MB-106 <CheckCheck size={11} />
          </div>
        </div>
      </div>
    );
  }

  if (pillarId === 'communication' && index === 1) {
    return (
      <div className="rounded-[14px] p-3 mb-4 flex items-center justify-between gap-2" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}>
        <div className="w-9 h-9 rounded-full flex items-center justify-center text-white shrink-0" style={{ background: 'var(--primary)' }}>
          <Send size={15} />
        </div>
        <div className="flex-1 flex items-center justify-center gap-1">
          {['Y3-A', 'Y3-B', 'Y3-C'].map((b) => (
            <span key={b} className="px-2 py-1 rounded-full text-[10px] font-bold" style={{ background: 'var(--tag-announcement-bg)', color: 'var(--tag-announcement-text)' }}>
              {b}
            </span>
          ))}
        </div>
        <span className="text-[10px] font-bold" style={{ color: 'var(--success)' }}>1-Click</span>
      </div>
    );
  }

  if (pillarId === 'communication' && index === 2) {
    return (
      <div className="rounded-[14px] p-3 mb-4 flex items-center gap-2.5" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}>
        <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0" style={{ background: 'var(--tag-announcement-bg)', color: 'var(--primary)' }}>
          <Megaphone size={17} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1 text-[11.5px] font-bold" style={{ color: 'var(--text)' }}>
            <span>Official Notice</span>
            <ShieldCheck size={13} style={{ color: 'var(--primary)' }} />
          </div>
          <div className="h-2 w-4/5 rounded-full mt-1.5" style={{ background: 'var(--divider)' }} />
        </div>
        <Bell size={15} style={{ color: 'var(--primary)' }} />
      </div>
    );
  }

  // 03. CAMPUS ACTIVITIES & SOCIAL
  if (pillarId === 'campus' && index === 0) {
    return (
      <div className="rounded-[14px] p-3 mb-4 flex items-center justify-between gap-2.5" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}>
        <div className="flex items-center gap-2.5">
          <div className="w-10 h-10 rounded-xl flex flex-col items-center justify-center font-bold leading-none" style={{ background: 'var(--tag-announcement-bg)', color: 'var(--primary)' }}>
            <span className="text-[13px]">14</span>
            <span className="text-[8.5px] uppercase mt-0.5">FEB</span>
          </div>
          <div>
            <div className="text-[11.5px] font-bold" style={{ color: 'var(--text)' }}>Tech Fair</div>
            <div className="text-[10px]" style={{ color: 'var(--text-light)' }}>Student Affairs</div>
          </div>
        </div>
        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10.5px] font-bold text-white" style={{ background: 'var(--primary)' }}>
          <CalendarCheck size={11} /> Join
        </span>
      </div>
    );
  }

  if (pillarId === 'campus' && index === 1) {
    return (
      <div className="rounded-[14px] p-3 mb-4 flex items-center justify-between gap-2" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}>
        <div className="flex items-center gap-2">
          <div className="w-9 h-9 rounded-xl flex items-center justify-center" style={{ background: 'var(--tag-lost-bg)', color: 'var(--tag-lost-text)' }}>
            <Search size={16} />
          </div>
          <div>
            <div className="text-[11.5px] font-bold" style={{ color: 'var(--text)' }}>Student ID Card</div>
            <div className="text-[10px]" style={{ color: 'var(--success)' }}>Found · Room 204 ✓</div>
          </div>
        </div>
      </div>
    );
  }

  if (pillarId === 'campus' && index === 2) {
    return (
      <div className="rounded-[14px] p-3 mb-4 flex items-center justify-around" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}>
        <span className="inline-flex items-center gap-1 text-[11.5px] font-semibold" style={{ color: '#ef4444' }}>
          <Heart size={14} fill="#ef4444" /> 42
        </span>
        <span className="inline-flex items-center gap-1 text-[11.5px] font-semibold" style={{ color: 'var(--primary)' }}>
          <MessageCircle size={14} /> 12
        </span>
        <span className="inline-flex items-center gap-1 text-[11.5px] font-semibold" style={{ color: 'var(--success)' }}>
          <Share2 size={14} /> Share
        </span>
      </div>
    );
  }

  // 04. ADMIN & SYSTEM
  if (pillarId === 'admin' && index === 0) {
    return (
      <div className="rounded-[14px] p-3 mb-4 flex items-center justify-between" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}>
        <div className="flex items-center gap-2">
          <Users size={16} style={{ color: 'var(--primary)' }} />
          <span className="text-[11.5px] font-bold" style={{ color: 'var(--text)' }}>6 RBAC Roles</span>
        </div>
        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold" style={{ background: 'var(--tag-event-bg)', color: 'var(--tag-event-text)' }}>
          Verified ✓
        </span>
      </div>
    );
  }

  if (pillarId === 'admin' && index === 1) {
    return (
      <div className="rounded-[14px] p-3 mb-4 flex items-center justify-center gap-2 text-[10.5px] font-bold" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)', color: 'var(--text)' }}>
        <Building2 size={15} style={{ color: 'var(--primary)' }} />
        <span>Campus</span>
        <span style={{ color: 'var(--text-lighter)' }}>→</span>
        <span>Depts</span>
        <span style={{ color: 'var(--text-lighter)' }}>→</span>
        <span>Classes</span>
      </div>
    );
  }

  return (
    <div className="rounded-[14px] p-3 mb-4 flex items-center justify-between" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)' }}>
      <div className="flex items-center gap-2">
        <Database size={16} style={{ color: 'var(--success)' }} />
        <span className="text-[11.5px] font-bold" style={{ color: 'var(--text)' }}>Secure DB</span>
      </div>
      <span className="inline-flex items-center gap-1 text-[10.5px] font-bold" style={{ color: 'var(--success)' }}>
        <ShieldCheck size={13} /> Protected
      </span>
    </div>
  );
}
