'use client';

import { useEffect, useRef, useState } from 'react';
import { Menu, X } from 'lucide-react';
import ThemeToggle from '@/components/shared/ThemeToggle';
import { STORY_BRAND, type LandingLang } from './storyContent';

interface LandingNavProps {
  lang: LandingLang;
  onLangChange: (lang: LandingLang) => void;
  onOpenLogin: () => void;
}

const NAV_LINKS: { href: string; label: Record<LandingLang, string> }[] = [
  { href: '#story', label: { en: 'Story', my: 'အစ' } },
  { href: '#why', label: { en: 'Why UniConnect', my: 'ရည်ရွယ်ချက်' } },
  { href: '#modules', label: { en: 'Modules', my: 'လုပ်ဆောင်ချက်များ' } },
  { href: '#roles', label: { en: 'RBAC Roles', my: 'ရာထူးခွင့်ပြုချက်' } },
];

export default function LandingNav({ lang, onLangChange, onOpenLogin }: LandingNavProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const menuBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    closeBtnRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
        menuBtnRef.current?.focus();
      }
    };

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);

    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const handleLinkClick = () => {
    setMenuOpen(false);
  };

  return (
    <>
      <header
        className="fixed top-0 inset-x-0 z-50 border-b transition-colors"
        style={{
          paddingTop: 'env(safe-area-inset-top, 0px)',
          background: 'var(--nav-bg)',
          backdropFilter: 'saturate(200%) blur(24px)',
          WebkitBackdropFilter: 'saturate(200%) blur(24px)',
          borderColor: 'var(--glass-border)',
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        <div className="max-w-[1280px] mx-auto h-14 sm:h-16 px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-4">
          {/* Brand symbol & wordmark (Official UCST Crest preserved) */}
          <a
            href="#story"
            className="flex items-center gap-2.5 min-h-[44px] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary rounded-lg"
          >
            <img
              src={STORY_BRAND.crestPath}
              alt={`${STORY_BRAND.institution} official crest`}
              className="w-8 h-8 object-contain shrink-0"
            />
            <div className="leading-tight">
              <span
                className="block text-[15px] font-semibold tracking-[-0.02em]"
                style={{ color: 'var(--text)' }}
              >
                {STORY_BRAND.name}
              </span>
              <span
                className="hidden sm:block text-[10px] uppercase tracking-[0.08em]"
                style={{ color: 'var(--text-light)' }}
              >
                {lang === 'my' ? STORY_BRAND.institutionMy : STORY_BRAND.shortInstitution}
              </span>
            </div>
          </a>

          {/* Desktop Navigation */}
          <nav className="hidden lg:flex items-center gap-6" aria-label="Primary navigation">
            {NAV_LINKS.map((item) => (
              <a
                key={item.href}
                href={item.href}
                className="text-[13px] font-medium transition-colors hover:opacity-100"
                style={{ color: 'var(--text-light)' }}
              >
                {item.label[lang]}
              </a>
            ))}
          </nav>

          {/* Desktop Actions */}
          <div className="hidden md:flex items-center gap-2.5">
            {/* Bilingual EN / မြန်မာ Pill Switch */}
            <div
              className="inline-flex items-center p-0.5 rounded-full"
              style={{
                background: 'var(--surface-soft)',
                border: '1px solid var(--glass-border)',
              }}
              role="group"
              aria-label="Language"
            >
              <button
                type="button"
                onClick={() => onLangChange('en')}
                className="px-2.5 h-7 rounded-full text-[11.5px] font-semibold transition-all cursor-pointer"
                style={{
                  background: lang === 'en' ? 'var(--primary)' : 'transparent',
                  color: lang === 'en' ? '#ffffff' : 'var(--text-light)',
                }}
              >
                EN
              </button>
              <button
                type="button"
                onClick={() => onLangChange('my')}
                className="px-2.5 h-7 rounded-full text-[11.5px] font-semibold transition-all cursor-pointer"
                style={{
                  background: lang === 'my' ? 'var(--primary)' : 'transparent',
                  color: lang === 'my' ? '#ffffff' : 'var(--text-light)',
                }}
              >
                မြန်မာ
              </button>
            </div>

            <div
              className="flex items-center justify-center w-9 h-9 rounded-full"
              style={{
                background: 'var(--surface-soft)',
                border: '1px solid var(--glass-border)',
              }}
            >
              <ThemeToggle />
            </div>

            <button
              type="button"
              onClick={onOpenLogin}
              className="btn btn-primary btn-sm rounded-full px-5 h-9 min-h-0"
            >
              {lang === 'my' ? 'ဝင်ရောက်ရန်' : 'Sign In'}
            </button>
          </div>

          {/* Mobile Right Controls — 44x44px touch targets */}
          <div className="flex md:hidden items-center gap-1.5">
            <button
              type="button"
              onClick={() => onLangChange(lang === 'en' ? 'my' : 'en')}
              className="inline-flex items-center justify-center min-h-[36px] px-3 rounded-full text-[11.5px] font-semibold"
              style={{
                background: 'var(--surface-soft)',
                border: '1px solid var(--glass-border)',
                color: 'var(--text)',
              }}
              aria-label="Switch language"
            >
              {lang === 'en' ? 'မြန်မာ' : 'EN'}
            </button>
            <button
              ref={menuBtnRef}
              type="button"
              onClick={() => setMenuOpen(true)}
              aria-label="Open menu"
              aria-expanded={menuOpen}
              aria-controls="mobile-landing-menu"
              className="inline-flex items-center justify-center w-11 h-11 rounded-full transition-colors"
              style={{ color: 'var(--text)' }}
            >
              <Menu size={22} strokeWidth={1.8} />
            </button>
          </div>
        </div>
      </header>

      {/* Accessible Full-Screen Theme-Adaptive Liquid Glass Mobile Drawer */}
      {menuOpen && (
        <div
          id="mobile-landing-menu"
          role="dialog"
          aria-modal="true"
          aria-label="Mobile navigation"
          className="fixed inset-0 z-[60] flex flex-col backdrop-blur-3xl"
          style={{
            background: 'var(--sidebar-drawer-bg)',
            color: 'var(--text)',
            paddingTop: 'env(safe-area-inset-top, 0px)',
            paddingBottom: 'env(safe-area-inset-bottom, 0px)',
          }}
        >
          <div
            className="h-14 px-4 flex items-center justify-between border-b"
            style={{ borderColor: 'var(--divider)' }}
          >
            <div className="flex items-center gap-2.5">
              <img src={STORY_BRAND.crestPath} alt="" className="w-8 h-8 object-contain" />
              <span className="text-[15px] font-semibold tracking-[-0.02em]">
                {STORY_BRAND.name}
              </span>
            </div>
            <button
              ref={closeBtnRef}
              type="button"
              onClick={() => {
                setMenuOpen(false);
                menuBtnRef.current?.focus();
              }}
              aria-label="Close menu"
              className="inline-flex items-center justify-center w-11 h-11 rounded-full transition-colors"
              style={{ color: 'var(--text)' }}
            >
              <X size={22} strokeWidth={1.8} />
            </button>
          </div>

          <nav className="flex-1 flex flex-col justify-center px-6 gap-1" aria-label="Mobile links">
            {NAV_LINKS.map((item) => (
              <a
                key={item.href}
                href={item.href}
                onClick={handleLinkClick}
                className="py-3.5 text-[26px] font-semibold tracking-[-0.03em] border-b transition-colors"
                style={{ borderColor: 'var(--divider)', color: 'var(--text)' }}
              >
                {item.label[lang]}
              </a>
            ))}

            <div className="pt-6 flex items-center justify-between gap-4">
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenLogin();
                }}
                className="btn btn-primary flex-1 rounded-full min-h-[48px] text-[15px]"
              >
                {lang === 'my' ? 'စနစ်အတွင်း ဝင်ရောက်ရန်' : 'Sign In to Portal'}
              </button>
              <div
                className="flex items-center justify-center w-12 h-12 rounded-full"
                style={{
                  background: 'var(--surface-soft)',
                  border: '1px solid var(--glass-border)',
                }}
              >
                <ThemeToggle />
              </div>
            </div>
          </nav>

          <div
            className="px-6 py-5 text-[11px] uppercase tracking-[0.08em]"
            style={{ color: 'var(--text-light)' }}
          >
            {lang === 'my' ? STORY_BRAND.institutionMy : STORY_BRAND.institution}
          </div>
        </div>
      )}
    </>
  );
}
