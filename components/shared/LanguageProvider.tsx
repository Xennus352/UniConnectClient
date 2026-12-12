'use client';

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Languages } from 'lucide-react';

export type AppLanguage = 'en' | 'my';

const STORAGE_KEY = 'uniconnect-lang';

interface LanguageContextValue {
  lang: AppLanguage;
  setLang: (lang: AppLanguage) => void;
  toggleLang: () => void;
  t: (text: string) => string;
}

const LanguageContext = createContext<LanguageContextValue>({
  lang: 'en',
  setLang: () => {},
  toggleLang: () => {},
  t: (text) => text,
});

export function useLanguage() {
  return useContext(LanguageContext);
}

// Exact whole-string dictionary (case-insensitive lookup via normalized lowercase key).
// Brand name "UniConnect" and kept English terms ("Lab", "Lab.", "Roll Call", "Feed")
// are intentionally preserved in English.
const EXACT_MY: Record<string, string> = {
  // Navigation & Roles
  'dashboard': 'ပင်မစာမျက်နှာ',
  'home': 'ပင်မစာမျက်နှာ',
  'feed': 'Feed',
  'roll call': 'Roll Call',
  'lab': 'Lab',
  'lab.': 'Lab.',
  'lab timetable': 'Lab အချိန်ဇယား',
  'timetable': 'အချိန်ဇယား',
  'my timetable': 'ကျွန်ုပ်၏ အချိန်ဇယား',
  'published timetable': 'ထုတ်ပြန်ပြီး အချိန်ဇယား',
  'timetable generation': 'အချိန်ဇယား ထုတ်လုပ်ခြင်း',
  'lecturers': 'ဆရာ/ဆရာမများ',
  'students': 'ကျောင်းသား/သူများ',
  'courses': 'ဘာသာရပ်များ',
  'rooms': 'အခန်းများ',
  'sections': 'အတန်းခွဲများ',
  'departments': 'ဌာနများ',
  'academic terms': 'ပညာသင်နှစ်များ',
  'academic year': 'ပညာသင်နှစ်',
  'events': 'ပွဲများ',
  'announcements': 'ကြေညာချက်များ',
  'lost & found': 'ပျောက်ဆုံးနှင့် တွေ့ရှိ',
  'lost and found': 'ပျောက်ဆုံးနှင့် တွေ့ရှိ',
  'messages': 'မက်ဆေ့ချ်များ',
  'chat': 'စကားပြောခန်း',
  'notifications': 'အသိပေးချက်များ',
  'settings': 'ဆက်တင်များ',
  'profile': 'ပရိုဖိုင်',
  'appearance': 'အသွင်အပြင်',
  'blocked': 'ပိတ်ထားသူများ',
  'blocked users': 'ပိတ်ထားသော အသုံးပြုသူများ',
  'users': 'အသုံးပြုသူများ',
  'moderation': 'စိစစ်ရေး',
  'reports': 'အစီရင်ခံစာများ',
  'overview': 'အကျဉ်းချုပ်',
  'schedules': 'အချိန်ဇယားများ',
  'attendance': 'တက်ရောက်မှု',
  'sign out': 'ထွက်မည်',
  'log out': 'ထွက်မည်',
  'logout': 'ထွက်မည်',

  // Roles
  'admin': 'စီမံခန့်ခွဲသူ',
  'administrator': 'စီမံခန့်ခွဲသူ',
  'lecturer': 'ဆရာ/ဆရာမ',
  'student': 'ကျောင်းသား/သူ',
  'student affairs': 'ကျောင်းသားရေးရာ',
  'student-affair': 'ကျောင်းသားရေးရာ',

  // Terms (user-specified exact Burmese labels)
  'midterm': 'ပထမနှစ်ဝက်ပညာသင်နှစ်',
  'mid term': 'ပထမနှစ်ဝက်ပညာသင်နှစ်',
  'mid-term': 'ပထမနှစ်ဝက်ပညာသင်နှစ်',
  'midterm exam': 'ပထမနှစ်ဝက်ပညာသင်နှစ်',
  'mid term exam': 'ပထမနှစ်ဝက်ပညာသင်နှစ်',
  'mid-term exam': 'ပထမနှစ်ဝက်ပညာသင်နှစ်',
  'midterm term': 'ပထမနှစ်ဝက်ပညာသင်နှစ်',
  'first term': 'ပထမနှစ်ဝက်ပညာသင်နှစ်',
  'final': 'ဒုတိယနှစ်ဝက်ပညာသင်နှစ်',
  'final exam': 'ဒုတိယနှစ်ဝက်ပညာသင်နှစ်',
  'final term': 'ဒုတိယနှစ်ဝက်ပညာသင်နှစ်',
  'second term': 'ဒုတိယနှစ်ဝက်ပညာသင်နှစ်',
  'base term': 'အခြေခံပညာသင်နှစ်',

  // Timetable Generation & Recently Generated
  'recently generated': 'မကြာသေးမီက ထုတ်လုပ်ထားသည်',
  'recently updated': 'မကြာသေးမီက ပြင်ဆင်ထားသည်',
  'latest': 'နောက်ဆုံး',
  'generation sessions': 'အချိန်ဇယား ထုတ်လုပ်မှုမှတ်တမ်းများ',
  'create draft generation': 'အချိန်ဇယားမူကြမ်း အသစ်ဖန်တီးမည်',
  'generate timetable': 'အချိန်ဇယား ထုတ်လုပ်မည်',
  'regenerate': 'ပြန်လည်ထုတ်လုပ်မည်',
  'regenerate timetable': 'အချိန်ဇယား ပြန်လည်ထုတ်လုပ်မည်',
  'import excel': 'Excel ထည့်သွင်းမည်',
  'publish': 'ထုတ်ပြန်မည်',
  'published': 'ထုတ်ပြန်ပြီး',
  'published only': 'ထုတ်ပြန်ပြီးသာ',
  'completed': 'ပြီးစီးပြီး',
  'pending': 'စောင့်ဆိုင်းဆဲ',
  'draft': 'မူကြမ်း',
  'queued': 'တန်းစီထားသည်',
  'generating': 'ထုတ်လုပ်နေသည်',
  'failed': 'မအောင်မြင်ပါ',
  'active': 'လက်ရှိ',
  'inactive': 'မလုပ်ဆောင်တော့ပါ',
  'view': 'ကြည့်မည်',
  'review': 'စစ်ဆေးမည်',
  'open': 'ဖွင့်မည်',
  'edit': 'ပြင်ဆင်မည်',
  'delete': 'ဖျက်မည်',
  'cancel': 'ပယ်ဖျက်မည်',
  'save': 'သိမ်းမည်',
  'save changes': 'ပြောင်းလဲမှုများ သိမ်းမည်',
  'save preferences': 'ဆက်တင်များ သိမ်းမည်',
  'reset': 'ပြန်လည်သတ်မှတ်မည်',
  'retry': 'ထပ်မံကြိုးစားမည်',
  'back': 'နောက်သို့',
  'close': 'ပိတ်မည်',
  'confirm': 'အတည်ပြုမည်',
  'search': 'ရှာဖွေမည်',
  'search people, posts...': 'လူများ၊ ပို့စ်များ ရှာဖွေပါ...',
  'loading...': 'ခေတ္တစောင့်ပါ...',
  'loading generations…': 'အချိန်ဇယားမှတ်တမ်းများ ဖတ်နေသည်…',

  // Filters & Labels
  'all semesters': 'စာသင်နှစ်အားလုံး',
  'all sections': 'အတန်းခွဲအားလုံး',
  'all days': 'နေ့ရက်အားလုံး',
  'all lab courses': 'Lab ဘာသာရပ်အားလုံး',
  'all lab rooms': 'Lab အခန်းအားလုံး',
  'group by: lab room': 'အုပ်စုခွဲပုံ - Lab အခန်းအလိုက်',
  'group by: semester & section': 'အုပ်စုခွဲပုံ - စာသင်နှစ်နှင့် အတန်းခွဲအလိုက်',
  'no lab schedules available': 'Lab အချိန်ဇယား မရှိသေးပါ',
  'no generation sessions yet': 'အချိန်ဇယား ထုတ်လုပ်မှုမှတ်တမ်း မရှိသေးပါ',
  'room not assigned': 'အခန်း မသတ်မှတ်ရသေးပါ',

  // Days & Periods
  'day': 'နေ့',
  'monday': 'တနင်္လာ',
  'tuesday': 'အင်္ဂါ',
  'wednesday': 'ဗုဒ္ဓဟူး',
  'thursday': 'ကြာသပတေး',
  'friday': 'သောကြာ',
  'saturday': 'စနေ',
  'sunday': 'တနင်္ဂနွေ',
  'mon': 'တနင်္လာ',
  'tue': 'အင်္ဂါ',
  'wed': 'ဗုဒ္ဓဟူး',
  'thu': 'ကြာသပတေး',
  'fri': 'သောကြာ',
  'sat': 'စနေ',
  'sun': 'တနင်္ဂနွေ',
  'lunch': 'နေ့လယ်စာနားချိန်',

  // Settings & Profile
  'full name': 'အမည်အပြည့်အစုံ',
  'email address': 'အီးမေးလ်လိပ်စာ',
  'department': 'ဌာန',
  'phone number': 'ဖုန်းနံပါတ်',
  'notification preferences': 'အသိပေးချက် ဆက်တင်များ',
  'manage your account and preferences': 'သင့်အကောင့်နှင့် ဆက်တင်များကို စီမံခန့်ခွဲပါ',
  'click to open roll call': 'Roll Call ဖွင့်ရန် နှိပ်ပါ',
};

// Phrase-level regex replacements applied only when exact lookup does not match.
// Order matters: longer phrases first; never touch UniConnect, Lab., Roll Call, Feed.
const PHRASE_REPLACEMENTS: Array<[RegExp, string]> = [
  [/(?<![A-Za-z0-9_-])Mid[\s-]?Term\s+Exam(?![A-Za-z0-9_-])/gi, 'ပထမနှစ်ဝက်ပညာသင်နှစ်'],
  [/(?<![A-Za-z0-9_-])Midterm\s+Term(?![A-Za-z0-9_-])/gi, 'ပထမနှစ်ဝက်ပညာသင်နှစ်'],
  [/(?<![A-Za-z0-9_-])Mid[\s-]?Term(?![A-Za-z0-9_-])/gi, 'ပထမနှစ်ဝက်ပညာသင်နှစ်'],
  [/(?<![A-Za-z0-9_-])First\s+Term(?![A-Za-z0-9_-])/gi, 'ပထမနှစ်ဝက်ပညာသင်နှစ်'],
  [/(?<![A-Za-z0-9_-])Final\s+Exam(?![A-Za-z0-9_-])/gi, 'ဒုတိယနှစ်ဝက်ပညာသင်နှစ်'],
  [/(?<![A-Za-z0-9_-])Final\s+Term(?![A-Za-z0-9_-])/gi, 'ဒုတိယနှစ်ဝက်ပညာသင်နှစ်'],
  [/(?<![A-Za-z0-9_-])Second\s+Term(?![A-Za-z0-9_-])/gi, 'ဒုတိယနှစ်ဝက်ပညာသင်နှစ်'],
  [/(?<![A-Za-z0-9_-])Final(?![A-Za-z0-9_-])/gi, 'ဒုတိယနှစ်ဝက်ပညာသင်နှစ်'],
  [/(?<![A-Za-z0-9_-])Base\s+Term(?![A-Za-z0-9_-])/gi, 'အခြေခံပညာသင်နှစ်'],
  [/\bRecently Generated\b/g, 'မကြာသေးမီက ထုတ်လုပ်ထားသည်'],
  [/\bRecently Updated\b/g, 'မကြာသေးမီက ပြင်ဆင်ထားသည်'],
  [/\bTimetable Generation\b/g, 'အချိန်ဇယား ထုတ်လုပ်ခြင်း'],
  [/\bLab Timetable\b/g, 'Lab အချိန်ဇယား'],
  [/\bLab Room\b/g, 'Lab အခန်း'],
  [/\bGeneration Sessions\b/g, 'အချိန်ဇယား ထုတ်လုပ်မှုမှတ်တမ်းများ'],
  [/\bAcademic Year\b/gi, 'ပညာသင်နှစ်'],
  [/\bSemester (\d+)\b/g, 'စာသင်နှစ် $1'],
  [/\bSection ([A-Za-z0-9+]+)\b/g, 'အတန်းခွဲ $1'],
  [/^Created\b/, 'ဖန်တီးချိန်'],
  [/^Updated\b/, 'ပြင်ဆင်ချိန်'],
  [/\bPublished timetable\b/gi, 'ထုတ်ပြန်ပြီး အချိန်ဇယား'],
  [/\bno published timetable\b/gi, 'ထုတ်ပြန်ပြီး အချိန်ဇယား မရှိပါ'],
  [/\bby admin\b/gi, 'စီမံခန့်ခွဲသူ မှ'],
  [/\bby hod\b/gi, 'ဌာနမှူး မှ'],
  [/\b\(admin\)/gi, '(စီမံခန့်ခွဲသူ)'],
  [/\b\(hod\)/gi, '(ဌာနမှူး)'],
  [/\b\(active\)/gi, '(လက်ရှိ)'],
];

export function translateToBurmese(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return input;
  // Preserve UniConnect brand & exact protected English tokens
  if (
    trimmed === 'UniConnect' ||
    trimmed === 'Lab' ||
    trimmed === 'Lab.' ||
    trimmed === 'Roll Call' ||
    trimmed === 'Feed'
  ) {
    return input;
  }

  const exact = EXACT_MY[trimmed.toLowerCase()];
  if (exact !== undefined) {
    const leading = input.match(/^\s*/)?.[0] ?? '';
    const trailing = input.match(/\s*$/)?.[0] ?? '';
    return `${leading}${exact}${trailing}`;
  }

  let out = input;
  for (const [pattern, replacement] of PHRASE_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'INPUT', 'CODE', 'PRE', 'NOSCRIPT', 'SVG']);

function shouldSkipNode(node: Node): boolean {
  let el: HTMLElement | null =
    node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
  while (el) {
    if (SKIP_TAGS.has(el.tagName)) return true;
    if (el.dataset?.noTranslate === 'true' || el.hasAttribute('data-no-translate')) return true;
    el = el.parentElement;
  }
  return false;
}

export function LanguageProvider({ children }: { children: React.ReactNode }) {
  const [lang, setLangState] = useState<AppLanguage>(() => {
    if (typeof window === 'undefined') return 'en';
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      return saved === 'my' ? 'my' : 'en';
    } catch {
      return 'en';
    }
  });

  const setLang = useCallback((next: AppLanguage) => {
    setLangState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  const toggleLang = useCallback(() => {
    setLang(lang === 'en' ? 'my' : 'en');
  }, [lang, setLang]);

  const t = useCallback(
    (text: string) => (lang === 'my' ? translateToBurmese(text) : text),
    [lang],
  );

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  // Global lossless DOM translator for every role & every page.
  useEffect(() => {
    const originalTextMap = new WeakMap<Text, string>();
    const originalPlaceholderMap = new WeakMap<HTMLElement, string>();
    const translatedTextNodes = new Set<Text>();
    const translatedInputs = new Set<HTMLElement>();

    const applyToTextNode = (node: Text) => {
      if (shouldSkipNode(node)) return;
      const current = node.nodeValue ?? '';
      if (!current.trim()) return;
      const original = originalTextMap.get(node) ?? current;
      if (!originalTextMap.has(node)) originalTextMap.set(node, original);
      const next = translateToBurmese(original);
      if (next !== current) {
        node.nodeValue = next;
        translatedTextNodes.add(node);
      }
    };

    const applyToElement = (el: HTMLElement) => {
      if (shouldSkipNode(el)) return;
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        const ph = el.getAttribute('placeholder');
        if (ph && ph.trim()) {
          const original = originalPlaceholderMap.get(el) ?? ph;
          if (!originalPlaceholderMap.has(el)) originalPlaceholderMap.set(el, original);
          const next = translateToBurmese(original);
          if (next !== ph) {
            el.setAttribute('placeholder', next);
            translatedInputs.add(el);
          }
        }
      }
    };

    const walk = (root: Node) => {
      if (root.nodeType === Node.TEXT_NODE) {
        applyToTextNode(root as Text);
        return;
      }
      if (root.nodeType !== Node.ELEMENT_NODE) return;
      const el = root as HTMLElement;
      if (shouldSkipNode(el)) return;
      applyToElement(el);
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
      let current: Node | null = walker.nextNode();
      while (current) {
        if (current.nodeType === Node.TEXT_NODE) {
          applyToTextNode(current as Text);
        } else if (current.nodeType === Node.ELEMENT_NODE) {
          applyToElement(current as HTMLElement);
        }
        current = walker.nextNode();
      }
    };

    if (lang !== 'my') return undefined;

    walk(document.body);

    let applying = false;
    const observer = new MutationObserver((mutations) => {
      if (applying) return;
      applying = true;
      try {
        for (const m of mutations) {
          if (m.type === 'childList') {
            m.addedNodes.forEach((n) => walk(n));
          } else if (m.type === 'characterData' && m.target.nodeType === Node.TEXT_NODE) {
            const textNode = m.target as Text;
            if (!shouldSkipNode(textNode)) {
              const val = textNode.nodeValue ?? '';
              originalTextMap.set(textNode, val);
              applyToTextNode(textNode);
            }
          }
        }
      } finally {
        applying = false;
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    return () => {
      observer.disconnect();
      for (const node of translatedTextNodes) {
        const orig = originalTextMap.get(node);
        if (orig !== undefined && node.isConnected) {
          node.nodeValue = orig;
        }
      }
      for (const el of translatedInputs) {
        const orig = originalPlaceholderMap.get(el);
        if (orig !== undefined && el.isConnected) {
          el.setAttribute('placeholder', orig);
        }
      }
    };
  }, [lang]);

  const value = useMemo<LanguageContextValue>(
    () => ({ lang, setLang, toggleLang, t }),
    [lang, setLang, toggleLang, t],
  );

  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

export function LanguageToggle() {
  const { lang, toggleLang } = useLanguage();
  const isBurmese = lang === 'my';

  return (
    <button
      type="button"
      onClick={toggleLang}
      data-no-translate="true"
      aria-label={isBurmese ? 'Switch language to English' : 'Switch language to Burmese'}
      title={isBurmese ? 'Switch to English' : 'မြန်မာဘာသာသို့ ပြောင်းမည်'}
      className="flex items-center justify-center gap-1.5 px-2.5 h-[38px] rounded-[10px] transition-all duration-200 cursor-pointer shrink-0"
      style={{
        background: isBurmese
          ? 'linear-gradient(135deg, var(--primary), var(--primary-dark))'
          : 'linear-gradient(135deg, var(--surface-soft), var(--surface-soft))',
        border: `1.5px solid ${isBurmese ? 'var(--primary)' : 'var(--surface-border)'}`,
        color: isBurmese ? '#ffffff' : 'var(--primary)',
        fontSize: 12,
        fontWeight: 700,
      }}
    >
      <Languages size={15} />
      <span>{isBurmese ? 'မြန်မာ' : 'EN'}</span>
    </button>
  );
}
