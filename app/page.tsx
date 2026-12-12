'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { AnimatePresence, motion } from 'framer-motion';
import {
  GraduationCap,
  Users,
  ShieldCheck,
  LogIn,
  Mail,
  Lock,
  BookOpen,
  CalendarCog,
  MessageSquare,
  Sparkles,
  Shield,
  X,
} from 'lucide-react';
import { LOGIN_CREDENTIALS } from '@/components/shared/constants';
import { backendLogin } from '@/components/shared/api';
import type { LoginResult } from '@/components/shared/api';
import { useSession } from '@/components/shared/session';
import LandingNav from '@/components/landing/LandingNav';
import CinematicScrollStage from '@/components/landing/CinematicScrollStage';
import { ScrollReveal } from '@/components/landing/ScrollReveal';
import {
  FeatureMiniScene,
  UnifiedComparisonFlow,
} from '@/components/landing/VisualMiniScenes';
import {
  RoleIllustration,
  type RoleIllustrationId,
} from '@/components/landing/RoleIllustrations';
import {
  STORY_BRAND,
  SYSTEM_PILLARS,
  type LandingLang,
  type PillarDetail,
} from '@/components/landing/storyContent';

const ROLE_ICONS = {
  student: BookOpen,
  lecturer: GraduationCap,
  'student-affair': ShieldCheck,
  admin: Users,
};

const PILLAR_ICONS: Record<PillarDetail['id'], typeof CalendarCog> = {
  academic: CalendarCog,
  communication: MessageSquare,
  campus: Sparkles,
  admin: Shield,
};

const VISUAL_ROLES: {
  id: RoleIllustrationId;
  en: string;
  my: string;
  tags: Record<LandingLang, string[]>;
}[] = [
  {
    id: 'student',
    en: 'Student',
    my: 'ကျောင်းသား',
    tags: { en: ['Timetable', 'Results', 'Chat'], my: ['အချိန်ဇယား', 'ရလဒ်', 'Chat'] },
  },
  {
    id: 'lecturer',
    en: 'Lecturer',
    my: 'ဆရာ/ဆရာမ',
    tags: { en: ['Roll Call', 'Courses', 'Labs'], my: ['Roll Call', 'ဘာသာရပ်', 'Lab'] },
  },
  {
    id: 'dept-head',
    en: 'Dept. Head',
    my: 'ဌာနမှူး',
    tags: { en: ['Workload', 'Schedule'], my: ['တာဝန်ခွဲဝေ', 'အချိန်ဇယား'] },
  },
  {
    id: 'student-affairs',
    en: 'Student Affairs',
    my: 'ကျောင်းသားရေးရာ',
    tags: { en: ['Events', 'Activities'], my: ['ပွဲများ', 'လှုပ်ရှားမှု'] },
  },
  {
    id: 'rector',
    en: 'Rector',
    my: 'ပါမောက္ခချုပ်',
    tags: { en: ['Campus', 'Notices'], my: ['ကြီးကြပ်မှု', 'ညွှန်ကြားချက်'] },
  },
  {
    id: 'admin',
    en: 'System Admin',
    my: 'System Admin',
    tags: { en: ['Users', 'RBAC', 'Security'], my: ['အကောင့်', 'RBAC', 'လုံခြုံရေး'] },
  },
];

export default function Home() {
  const router = useRouter();
  const { refresh } = useSession();
  const [lang, setLang] = useState<LandingLang>('en');
  const [activePillarId, setActivePillarId] = useState<PillarDetail['id']>('academic');
  const [loginOpen, setLoginOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);

  const activePillar =
    SYSTEM_PILLARS.find((p) => p.id === activePillarId) ?? SYSTEM_PILLARS[0];

  // Escape-to-close & body scroll lock while Sign-In Modal is open
  useEffect(() => {
    if (!loginOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLoginOpen(false);
    };
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [loginOpen]);

  const handleLogin = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!email.trim() || !password) {
      toast.error('Please enter your email and password.');
      return;
    }
    setLoggingIn(true);
    let result: LoginResult;
    try {
      result = await backendLogin(email.trim(), password);
    } catch (err) {
      setLoggingIn(false);
      toast.error(
        err instanceof Error
          ? err.message
          : 'Cannot reach the university server. Please try again.'
      );
      return;
    }
    try {
      await refresh();
    } catch {
      // session refresh failures are non-fatal; navigation still proceeds
    }
    toast.success(`Welcome back, ${result.name}!`);
    setLoginOpen(false);
    router.push(result.path);
  };

  const fillCredential = (c: (typeof LOGIN_CREDENTIALS)[number]) => {
    setEmail(c.email);
    setPassword(c.password);
  };

  return (
    <div className="min-h-screen overflow-x-clip">
      {/* Persistent Theme-Adaptive Liquid Glass Navigation */}
      <LandingNav
        lang={lang}
        onLangChange={setLang}
        onOpenLogin={() => setLoginOpen(true)}
      />

      {/* Top Campus Photo + 3D Crest + Floating Props Scroll Stage */}
      <CinematicScrollStage lang={lang} onOpenLogin={() => setLoginOpen(true)} />

      {/* 1. Why UniConnect — Visual Before vs. After */}
      <section id="why" className="py-16 sm:py-24 px-5 sm:px-8 lg:px-12">
        <div className="max-w-[1140px] mx-auto">
          <ScrollReveal className="text-center max-w-xl mx-auto mb-10">
            <div
              className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full text-[11px] font-semibold uppercase tracking-[0.09em] mb-3 liquid-glass"
              style={{ color: 'var(--primary)' }}
            >
              {lang === 'my' ? 'ဘာကြောင့် UniConnect' : 'Why UniConnect'}
            </div>
            <h2
              className={
                lang === 'my'
                  ? 'text-[26px] sm:text-[36px] font-semibold leading-[1.4]'
                  : 'text-[28px] sm:text-[40px] font-semibold tracking-[-0.03em] leading-[1.1]'
              }
              style={{ color: 'var(--text)' }}
            >
              {lang === 'my' ? 'အားလုံးကို တစ်နေရာတည်းမှာ။' : 'Stop switching apps.'}
            </h2>
          </ScrollReveal>

          <ScrollReveal delay={0.05} y={26}>
            <UnifiedComparisonFlow lang={lang} />
          </ScrollReveal>
        </div>
      </section>

      {/* 2. Interactive 4-Pillar Visual Explorer */}
      <section id="modules" className="py-14 sm:py-22 px-5 sm:px-8 lg:px-12">
        <div className="max-w-[1140px] mx-auto">
          <ScrollReveal className="flex flex-col lg:flex-row lg:items-end justify-between gap-6 mb-9">
            <div>
              <div
                className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full text-[11px] font-semibold uppercase tracking-[0.09em] mb-3 liquid-glass"
                style={{ color: 'var(--primary)' }}
              >
                {lang === 'my' ? 'အဓိက လုပ်ဆောင်ချက် ၄ ခု' : '4 Smart Modules'}
              </div>
              <h2
                className={
                  lang === 'my'
                    ? 'text-[26px] sm:text-[34px] font-semibold leading-[1.4]'
                    : 'text-[28px] sm:text-[38px] font-semibold tracking-[-0.03em] leading-[1.1]'
                }
                style={{ color: 'var(--text)' }}
              >
                {lang === 'my' ? 'ကြည့်ရုံနဲ့ နားလည်နိုင်တဲ့ စနစ်။' : 'See how it works.'}
              </h2>
            </div>

            <div
              className="liquid-glass p-1.5 rounded-[18px] inline-flex flex-wrap gap-1"
              role="tablist"
              aria-label="UniConnect system pillars"
            >
              {SYSTEM_PILLARS.map((pillar) => {
                const Icon = PILLAR_ICONS[pillar.id];
                const isActive = pillar.id === activePillar.id;
                return (
                  <button
                    key={pillar.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => setActivePillarId(pillar.id)}
                    className="inline-flex items-center gap-2 px-3.5 py-2 rounded-[13px] text-[12.5px] font-semibold transition-all cursor-pointer"
                    style={{
                      background: isActive ? 'var(--primary)' : 'transparent',
                      color: isActive ? '#ffffff' : 'var(--text-light)',
                      boxShadow: isActive
                        ? '0 4px 14px color-mix(in srgb, var(--primary) 34%, transparent)'
                        : 'none',
                    }}
                  >
                    <Icon size={14} />
                    <span>{pillar.label[lang]}</span>
                  </button>
                );
              })}
            </div>
          </ScrollReveal>

          <ScrollReveal delay={0.06} y={26}>
            <div className="liquid-glass-elevated rounded-[28px] p-5 sm:p-7">
              <AnimatePresence mode="wait">
                <motion.div
                  key={`${activePillar.id}-${lang}`}
                  initial={{ opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -8 }}
                  transition={{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }}
                  className="grid grid-cols-1 md:grid-cols-3 gap-5"
                >
                  {activePillar.features.map((feat, i) => (
                    <motion.article
                      key={i}
                      initial={{ opacity: 0, y: 14 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.32, delay: i * 0.06 }}
                      className="rounded-[22px] p-5 transition-transform duration-200 hover:-translate-y-1 flex flex-col"
                      style={{
                        background: 'var(--surface-soft)',
                        border: '1px solid var(--glass-border)',
                      }}
                    >
                      <FeatureMiniScene pillarId={activePillar.id} index={i} />

                      <span
                        className="self-start text-[10px] font-bold uppercase tracking-[0.07em] px-2.5 py-0.5 rounded-full mb-2"
                        style={{
                          background: 'var(--tag-announcement-bg)',
                          color: 'var(--tag-announcement-text)',
                        }}
                      >
                        {feat.highlight[lang]}
                      </span>
                      <h3
                        className="text-[15.5px] font-semibold leading-[1.4]"
                        style={{ color: 'var(--text)' }}
                      >
                        {feat.title[lang]}
                      </h3>
                    </motion.article>
                  ))}
                </motion.div>
              </AnimatePresence>
            </div>
          </ScrollReveal>
        </div>
      </section>

      {/* 3. Visual 6-Role RBAC Cards with Animated SVG Illustrations + Scroll Motion */}
      <section id="roles" className="py-14 sm:py-24 px-5 sm:px-8 lg:px-12">
        <div className="max-w-[1140px] mx-auto">
          <ScrollReveal className="text-center max-w-xl mx-auto mb-10">
            <div
              className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full text-[11px] font-semibold uppercase tracking-[0.09em] mb-3 liquid-glass"
              style={{ color: 'var(--primary)' }}
            >
              RBAC · 6 Roles
            </div>
            <h2
              className={
                lang === 'my'
                  ? 'text-[26px] sm:text-[34px] font-semibold leading-[1.4]'
                  : 'text-[28px] sm:text-[38px] font-semibold tracking-[-0.03em] leading-[1.1]'
              }
              style={{ color: 'var(--text)' }}
            >
              {lang === 'my' ? 'လူတိုင်းအတွက် သီးသန့် Portal။' : 'Made for everyone on campus.'}
            </h2>
          </ScrollReveal>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
            {VISUAL_ROLES.map((role, idx) => (
              <motion.div
                key={role.id}
                initial={{ opacity: 0, y: 36, scale: 0.94 }}
                whileInView={{ opacity: 1, y: 0, scale: 1 }}
                viewport={{ once: false, amount: 0.2 }}
                transition={{
                  duration: 0.55,
                  delay: (idx % 3) * 0.08,
                  ease: [0.22, 1, 0.36, 1],
                }}
              >
                <div className="liquid-glass-card h-full rounded-[24px] p-6 flex flex-col items-center text-center gap-3 transition-transform duration-200 hover:-translate-y-1.5">
                  <RoleIllustration id={role.id} />
                  <div
                    className="text-[16px] font-semibold tracking-[-0.015em]"
                    style={{ color: 'var(--text)' }}
                  >
                    {lang === 'my' ? role.my : role.en}
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-1.5">
                    {role.tags[lang].map((tag) => (
                      <span
                        key={tag}
                        className="px-2.5 py-0.5 rounded-full text-[11px] font-medium"
                        style={{
                          background: 'var(--surface-soft)',
                          border: '1px solid var(--glass-border)',
                          color: 'var(--text-light)',
                        }}
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                </div>
              </motion.div>
            ))}
          </div>
        </div>
      </section>

      {/* Minimal Liquid Glass Footer */}
      <footer
        className="py-8 px-5 sm:px-8 lg:px-12 border-t text-[12.5px] liquid-glass"
        style={{
          borderColor: 'var(--divider)',
          color: 'var(--text-light)',
        }}
      >
        <div className="max-w-[1140px] mx-auto flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <img src={STORY_BRAND.crestPath} alt="" className="w-6 h-6 object-contain" />
            <span>
              <strong style={{ color: 'var(--text)' }}>{STORY_BRAND.name}</strong> &middot;{' '}
              {lang === 'my' ? STORY_BRAND.institutionMy : STORY_BRAND.institution}
            </span>
          </div>
          <div className="flex items-center gap-5">
            <button
              type="button"
              onClick={() => setLoginOpen(true)}
              className="font-semibold hover:underline cursor-pointer bg-transparent border-none p-0"
              style={{ color: 'var(--primary)' }}
            >
              {lang === 'my' ? 'ဝင်ရောက်ရန်' : 'Sign In'}
            </button>
            <a href="#story" className="hover:underline">
              {lang === 'my' ? 'အပေါ်သို့' : 'Back to top'}
            </a>
          </div>
        </div>
      </footer>

      {/* Animated Liquid Glass Sign-In Modal */}
      <AnimatePresence>
        {loginOpen && (
          <motion.div
            key="login-modal-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            onClick={() => setLoginOpen(false)}
            className="fixed inset-0 z-[70] flex items-center justify-center p-4 sm:p-6 bg-slate-950/55 backdrop-blur-md"
            role="dialog"
            aria-modal="true"
            aria-label="Sign in to UniConnect"
          >
            <motion.div
              key="login-modal-card"
              initial={{ opacity: 0, scale: 0.92, y: 24 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.94, y: 16 }}
              transition={{ type: 'spring', stiffness: 360, damping: 28 }}
              onClick={(e) => e.stopPropagation()}
              className="relative w-full max-w-[920px] max-h-[92dvh] overflow-y-auto rounded-[28px] grid grid-cols-1 lg:grid-cols-[0.95fr_1fr]"
              style={{
                background: 'var(--sidebar-drawer-bg)',
                backdropFilter: 'saturate(210%) blur(32px)',
                WebkitBackdropFilter: 'saturate(210%) blur(32px)',
                border: '1px solid var(--glass-border)',
                boxShadow: 'var(--shadow-lg)',
              }}
            >
              {/* Close Button */}
              <button
                type="button"
                onClick={() => setLoginOpen(false)}
                aria-label="Close sign in dialog"
                className="absolute top-4 right-4 z-20 inline-flex items-center justify-center w-9 h-9 rounded-full cursor-pointer transition-transform hover:scale-105"
                style={{
                  background: 'var(--surface-soft)',
                  border: '1px solid var(--glass-border)',
                  color: 'var(--text)',
                }}
              >
                <X size={18} />
              </button>

              {/* Left Campus Visual Panel */}
              <div
                className="hidden lg:flex flex-col justify-between p-9 text-white relative overflow-hidden"
                style={{
                  backgroundImage: `url('/campus-ucst.jpg')`,
                  backgroundSize: 'cover',
                  backgroundPosition: 'center',
                }}
              >
                <div
                  className="absolute inset-0"
                  style={{
                    background:
                      'linear-gradient(160deg, rgba(10, 24, 52, 0.84) 0%, rgba(14, 38, 78, 0.72) 55%, rgba(0, 76, 153, 0.86) 100%)',
                  }}
                />
                <div className="relative z-10 flex items-center gap-3">
                  <img
                    src={STORY_BRAND.crestPath}
                    alt={`${STORY_BRAND.institution} Crest`}
                    className="w-11 h-11 object-contain"
                  />
                  <div>
                    <div className="text-[18px] font-semibold tracking-[-0.02em]">
                      {STORY_BRAND.name}
                    </div>
                    <div className="text-[11px] uppercase tracking-[0.08em] text-white/70">
                      {lang === 'my' ? STORY_BRAND.institutionMy : STORY_BRAND.shortInstitution}
                    </div>
                  </div>
                </div>

                <div className="relative z-10 my-6">
                  <h2
                    className={
                      lang === 'my'
                        ? 'text-[26px] font-semibold leading-[1.45]'
                        : 'text-[28px] font-semibold leading-[1.15] tracking-[-0.03em]'
                    }
                  >
                    {lang === 'my' ? 'သင့် Portal သို့ ဝင်ရောက်ပါ။' : 'One sign-in. Every role.'}
                  </h2>
                </div>

                <div className="relative z-10 grid grid-cols-2 gap-2.5">
                  {LOGIN_CREDENTIALS.map((c) => {
                    const Icon = ROLE_ICONS[c.role];
                    return (
                      <div
                        key={c.role}
                        className="flex items-center gap-2.5 rounded-[14px] px-3.5 py-2.5 bg-white/12 border border-white/20 backdrop-blur-md"
                      >
                        <Icon size={16} className="text-[#7dd3fc] shrink-0" />
                        <span className="text-[12.5px] font-semibold truncate">{c.label}</span>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Right Sign-In Form */}
              <div className="p-6 sm:p-9">
                <div className="lg:hidden flex items-center gap-3 mb-5 pr-10">
                  <img
                    src={STORY_BRAND.crestPath}
                    alt={`${STORY_BRAND.institution} Crest`}
                    className="w-10 h-10 object-contain"
                  />
                  <div>
                    <div
                      className="text-[17px] font-semibold tracking-[-0.02em]"
                      style={{ color: 'var(--text)' }}
                    >
                      {STORY_BRAND.name}
                    </div>
                    <div
                      className="text-[11px] uppercase tracking-[0.07em]"
                      style={{ color: 'var(--text-light)' }}
                    >
                      {lang === 'my' ? STORY_BRAND.institutionMy : STORY_BRAND.shortInstitution}
                    </div>
                  </div>
                </div>

                <h2
                  className={
                    lang === 'my'
                      ? 'text-[24px] font-semibold leading-[1.35] mb-1'
                      : 'text-[26px] font-semibold tracking-[-0.03em] mb-1'
                  }
                  style={{ color: 'var(--text)' }}
                >
                  {lang === 'my' ? 'ကြိုဆိုပါသည်' : 'Welcome back'}
                </h2>
                <p className="text-[13.5px] mb-6" style={{ color: 'var(--text-light)' }}>
                  {lang === 'my' ? 'တက္ကသိုလ်အကောင့်ဖြင့် ဝင်ရောက်ပါ။' : 'Sign in to your portal.'}
                </p>

                <form onSubmit={handleLogin} className="flex flex-col gap-4">
                  <label className="floating-label">
                    <input
                      type="email"
                      placeholder="Email"
                      className="input input-bordered w-full"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      required
                    />
                    <span className="flex items-center gap-1.5">
                      <Mail size={13} /> Email
                    </span>
                  </label>

                  <label className="floating-label">
                    <input
                      type="password"
                      placeholder="Password"
                      className="input input-bordered w-full"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      required
                    />
                    <span className="flex items-center gap-1.5">
                      <Lock size={13} /> Password
                    </span>
                  </label>

                  <button
                    type="submit"
                    className="btn btn-primary btn-block rounded-full mt-1 min-h-[46px]"
                    disabled={loggingIn}
                  >
                    {loggingIn ? (
                      <>
                        <span className="loading loading-spinner loading-sm" /> Signing in...
                      </>
                    ) : (
                      <>
                        <LogIn size={16} /> {lang === 'my' ? 'ဝင်ရောက်ရန်' : 'Sign In'}
                      </>
                    )}
                  </button>
                </form>

                <div className="divider text-[11px] uppercase tracking-[0.08em] text-base-content/45 my-5">
                  Demo accounts
                </div>

                <div className="grid grid-cols-2 gap-2">
                  {LOGIN_CREDENTIALS.map((c) => {
                    const Icon = ROLE_ICONS[c.role];
                    return (
                      <button
                        key={c.role}
                        type="button"
                        onClick={() => fillCredential(c)}
                        className="btn btn-outline btn-sm justify-start gap-2 rounded-[12px] min-h-[38px]"
                      >
                        <Icon size={14} className="text-primary shrink-0" />
                        <span className="truncate font-medium text-[12px]">{c.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
