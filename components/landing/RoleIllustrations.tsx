'use client';

import { motion } from 'framer-motion';

export type RoleIllustrationId =
  | 'student'
  | 'lecturer'
  | 'dept-head'
  | 'student-affairs'
  | 'finance'
  | 'rector'
  | 'admin';

/**
 * Custom animated, responsive SVG illustrations for each of the 7 campus roles.
 * Lightweight, crisp at any resolution, and understandable at a glance.
 */
export function RoleIllustration({ id }: { id: RoleIllustrationId }) {
  switch (id) {
    case 'student':
      return (
        <svg viewBox="0 0 120 88" className="w-28 h-20 overflow-visible" aria-hidden="true">
          <defs>
            <linearGradient id="stuBg" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.24" />
              <stop offset="100%" stopColor="#0284c7" stopOpacity="0.08" />
            </linearGradient>
          </defs>
          <rect x="8" y="8" width="104" height="72" rx="18" fill="url(#stuBg)" />
          {/* Open Laptop */}
          <motion.g animate={{ y: [0, -2.5, 0] }} transition={{ duration: 3, repeat: Infinity, ease: 'easeInOut' }}>
            <rect x="30" y="24" width="60" height="36" rx="6" fill="#0f172a" stroke="#38bdf8" strokeWidth="2" />
            <rect x="36" y="30" width="22" height="6" rx="3" fill="#38bdf8" opacity="0.85" />
            <rect x="36" y="40" width="38" height="4" rx="2" fill="#94a3b8" opacity="0.6" />
            <rect x="36" y="48" width="28" height="4" rx="2" fill="#34d399" opacity="0.85" />
            <path d="M22 62 H98 L92 68 H28 Z" fill="#64748b" />
          </motion.g>
          {/* Floating Graduation Cap */}
          <motion.g animate={{ y: [0, -4, 0], rotate: [-4, 4, -4] }} transition={{ duration: 3.4, repeat: Infinity, ease: 'easeInOut' }} style={{ originX: '88px', originY: '22px' }}>
            <polygon points="88,12 104,19 88,26 72,19" fill="#0284c7" />
            <rect x="81" y="22" width="14" height="6" rx="2" fill="#0369a1" />
            <circle cx="102" cy="24" r="2.5" fill="#facc15" />
          </motion.g>
        </svg>
      );

    case 'lecturer':
      return (
        <svg viewBox="0 0 120 88" className="w-28 h-20 overflow-visible" aria-hidden="true">
          <defs>
            <linearGradient id="lecBg" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#34d399" stopOpacity="0.24" />
              <stop offset="100%" stopColor="#16a34a" stopOpacity="0.08" />
            </linearGradient>
          </defs>
          <rect x="8" y="8" width="104" height="72" rx="18" fill="url(#lecBg)" />
          {/* Classroom Board */}
          <rect x="22" y="18" width="76" height="46" rx="8" fill="#0f2922" stroke="#34d399" strokeWidth="2" />
          <line x1="32" y1="31" x2="64" y2="31" stroke="#6ee7b7" strokeWidth="3" strokeLinecap="round" />
          <line x1="32" y1="41" x2="54" y2="41" stroke="#a7f3d0" strokeWidth="2.5" strokeLinecap="round" opacity="0.7" />
          <line x1="32" y1="50" x2="48" y2="50" stroke="#38bdf8" strokeWidth="2.5" strokeLinecap="round" opacity="0.8" />
          {/* Animated Live Roll-Call Check Badge */}
          <motion.g animate={{ scale: [1, 1.12, 1] }} transition={{ duration: 2.4, repeat: Infinity, ease: 'easeInOut' }} style={{ originX: '82px', originY: '48px' }}>
            <circle cx="82" cy="48" r="13" fill="#16a34a" stroke="#ffffff" strokeWidth="2" />
            <path d="M76 48 L80.5 52.5 L88.5 43.5" fill="none" stroke="#ffffff" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />
          </motion.g>
        </svg>
      );

    case 'dept-head':
      return (
        <svg viewBox="0 0 120 88" className="w-28 h-20 overflow-visible" aria-hidden="true">
          <defs>
            <linearGradient id="hodBg" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#a78bfa" stopOpacity="0.24" />
              <stop offset="100%" stopColor="#7c3aed" stopOpacity="0.08" />
            </linearGradient>
          </defs>
          <rect x="8" y="8" width="104" height="72" rx="18" fill="url(#hodBg)" />
          {/* Animated Timetable Blocks */}
          <rect x="22" y="18" width="76" height="52" rx="10" fill="#1e1b4b" stroke="#a78bfa" strokeWidth="1.8" />
          <motion.rect x="29" y="26" width="28" height="14" rx="4" fill="#8b5cf6" animate={{ opacity: [0.75, 1, 0.75] }} transition={{ duration: 2.2, repeat: Infinity }} />
          <motion.rect x="61" y="26" width="30" height="14" rx="4" fill="#38bdf8" animate={{ opacity: [1, 0.7, 1] }} transition={{ duration: 2.5, repeat: Infinity }} />
          <motion.rect x="29" y="45" width="38" height="16" rx="4" fill="#34d399" animate={{ opacity: [0.8, 1, 0.8] }} transition={{ duration: 2.8, repeat: Infinity }} />
          <motion.rect x="71" y="45" width="20" height="16" rx="4" fill="#facc15" animate={{ y: [0, -2, 0] }} transition={{ duration: 2.4, repeat: Infinity }} />
        </svg>
      );

    case 'student-affairs':
      return (
        <svg viewBox="0 0 120 88" className="w-28 h-20 overflow-visible" aria-hidden="true">
          <defs>
            <linearGradient id="saBg" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#fbbf24" stopOpacity="0.26" />
              <stop offset="100%" stopColor="#d97706" stopOpacity="0.08" />
            </linearGradient>
          </defs>
          <rect x="8" y="8" width="104" height="72" rx="18" fill="url(#saBg)" />
          {/* Megaphone + Pulsing Sound Waves */}
          <motion.g animate={{ rotate: [-4, 5, -4] }} transition={{ duration: 2.8, repeat: Infinity, ease: 'easeInOut' }} style={{ originX: '48px', originY: '48px' }}>
            <path d="M32 42 L68 26 V64 L32 48 Z" fill="#f59e0b" stroke="#ffffff" strokeWidth="1.5" strokeLinejoin="round" />
            <rect x="26" y="40" width="10" height="12" rx="3" fill="#b45309" />
            <rect x="34" y="50" width="7" height="14" rx="3" fill="#92400e" />
          </motion.g>
          <motion.path d="M77 35 Q85 45 77 55" fill="none" stroke="#f59e0b" strokeWidth="2.8" strokeLinecap="round" animate={{ opacity: [0.25, 1, 0.25] }} transition={{ duration: 1.6, repeat: Infinity }} />
          <motion.path d="M86 28 Q98 45 86 62" fill="none" stroke="#fbbf24" strokeWidth="2.5" strokeLinecap="round" animate={{ opacity: [0.2, 1, 0.2] }} transition={{ duration: 1.6, delay: 0.3, repeat: Infinity }} />
        </svg>
      );

    case 'finance':
      return (
        <svg viewBox="0 0 120 88" className="w-28 h-20 overflow-visible" aria-hidden="true">
          <defs>
            <linearGradient id="finBg" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#2dd4bf" stopOpacity="0.24" />
              <stop offset="100%" stopColor="#0d9488" stopOpacity="0.08" />
            </linearGradient>
          </defs>
          <rect x="8" y="8" width="104" height="72" rx="18" fill="url(#finBg)" />
          {/* Animated Bar Chart */}
          <motion.rect x="26" y="46" width="12" height="22" rx="4" fill="#14b8a6" animate={{ height: [22, 26, 22], y: [46, 42, 46] }} transition={{ duration: 2.6, repeat: Infinity }} />
          <motion.rect x="44" y="36" width="12" height="32" rx="4" fill="#0ea5e9" animate={{ height: [32, 38, 32], y: [36, 30, 36] }} transition={{ duration: 2.9, repeat: Infinity }} />
          <motion.rect x="62" y="26" width="12" height="42" rx="4" fill="#2dd4bf" animate={{ height: [42, 46, 42], y: [26, 22, 26] }} transition={{ duration: 2.4, repeat: Infinity }} />
          {/* Floating Gold Coin */}
          <motion.g animate={{ y: [0, -5, 0] }} transition={{ duration: 2.5, repeat: Infinity, ease: 'easeInOut' }}>
            <circle cx="88" cy="34" r="12" fill="#facc15" stroke="#fef08a" strokeWidth="2" />
            <text x="88" y="39" textAnchor="middle" fontSize="13" fontWeight="800" fill="#854d0e">$</text>
          </motion.g>
        </svg>
      );

    case 'rector':
      return (
        <svg viewBox="0 0 120 88" className="w-28 h-20 overflow-visible" aria-hidden="true">
          <defs>
            <linearGradient id="recBg" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#fb7185" stopOpacity="0.24" />
              <stop offset="100%" stopColor="#e11d48" stopOpacity="0.08" />
            </linearGradient>
          </defs>
          <rect x="8" y="8" width="104" height="72" rx="18" fill="url(#recBg)" />
          {/* University Pillars & Roof */}
          <polygon points="60,16 94,32 26,32" fill="#e11d48" />
          <rect x="30" y="34" width="60" height="4" rx="2" fill="#fda4af" />
          <rect x="34" y="40" width="8" height="22" rx="2" fill="#f8fafc" />
          <rect x="56" y="40" width="8" height="22" rx="2" fill="#f8fafc" />
          <rect x="78" y="40" width="8" height="22" rx="2" fill="#f8fafc" />
          <rect x="26" y="62" width="68" height="6" rx="3" fill="#be123c" />
          {/* Glowing Gold Crest Star */}
          <motion.circle cx="60" cy="25" r="4" fill="#facc15" animate={{ scale: [1, 1.35, 1] }} transition={{ duration: 2.2, repeat: Infinity }} />
        </svg>
      );

    case 'admin':
      return (
        <svg viewBox="0 0 120 88" className="w-28 h-20 overflow-visible" aria-hidden="true">
          <defs>
            <linearGradient id="admBg" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#60a5fa" stopOpacity="0.26" />
              <stop offset="100%" stopColor="#2563eb" stopOpacity="0.08" />
            </linearGradient>
          </defs>
          <rect x="8" y="8" width="104" height="72" rx="18" fill="url(#admBg)" />
          {/* Security Shield */}
          <motion.g animate={{ y: [0, -3, 0] }} transition={{ duration: 2.8, repeat: Infinity, ease: 'easeInOut' }}>
            <path d="M60 16 L84 26 V46 C84 60 72 68 60 73 C48 68 36 60 36 46 V26 Z" fill="#2563eb" stroke="#93c5fd" strokeWidth="2" />
            <path d="M51 45 L57 51 L70 38" fill="none" stroke="#ffffff" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" />
          </motion.g>
          {/* Orbiting Control Nodes */}
          <motion.circle cx="24" cy="30" r="4" fill="#38bdf8" animate={{ opacity: [0.4, 1, 0.4] }} transition={{ duration: 1.8, repeat: Infinity }} />
          <motion.circle cx="96" cy="54" r="4" fill="#34d399" animate={{ opacity: [1, 0.4, 1] }} transition={{ duration: 2.1, repeat: Infinity }} />
          <motion.circle cx="94" cy="24" r="3" fill="#facc15" animate={{ scale: [1, 1.3, 1] }} transition={{ duration: 2.4, repeat: Infinity }} />
        </svg>
      );
  }
}
