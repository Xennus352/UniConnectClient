'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowRight, ChevronDown } from 'lucide-react';
import Crest3DCanvas from './Crest3DCanvas';
import {
  STORY_BEATS,
  STORY_BRAND,
  STORY_MEDIA_CONFIG,
  type LandingLang,
  type StoryBeat,
} from './storyContent';

interface SequenceManifest {
  frameCount: number;
  pattern: string;
  padLength?: number;
  poster?: string;
}

interface CinematicScrollStageProps {
  lang: LandingLang;
  onOpenLogin: () => void;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function beatOpacity(beat: StoryBeat, progress: number): number {
  const [start, end] = beat.range;
  if (beat.isTransition) return 0;
  const fadeInEnd = start + (end - start) * 0.22;
  const fadeOutStart = end - (end - start) * 0.22;

  if (beat.id === 'opening') {
    if (progress <= fadeOutStart) return 1;
    return 1 - smoothstep(fadeOutStart, end, progress);
  }
  if (beat.id === 'resolution') {
    if (progress < start) return 0;
    return smoothstep(start, fadeInEnd, progress);
  }
  if (progress < start || progress > end) return 0;
  if (progress < fadeInEnd) return smoothstep(start, fadeInEnd, progress);
  if (progress > fadeOutStart) return 1 - smoothstep(fadeOutStart, end, progress);
  return 1;
}

function drawGlassCard(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  alpha: number,
  accentHex: string,
  isDark: boolean
) {
  ctx.save();
  ctx.globalAlpha = alpha;

  ctx.shadowColor = isDark ? 'rgba(4, 12, 28, 0.42)' : 'rgba(15, 42, 86, 0.14)';
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 12;

  const fill = ctx.createLinearGradient(x, y, x + w, y + h);
  if (isDark) {
    fill.addColorStop(0, 'rgba(46, 68, 108, 0.72)');
    fill.addColorStop(1, 'rgba(24, 38, 66, 0.80)');
  } else {
    fill.addColorStop(0, 'rgba(255, 255, 255, 0.84)');
    fill.addColorStop(1, 'rgba(235, 245, 255, 0.74)');
  }

  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();

  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;

  ctx.strokeStyle = isDark ? 'rgba(255, 255, 255, 0.24)' : 'rgba(255, 255, 255, 0.90)';
  ctx.lineWidth = 1.1;
  ctx.stroke();

  ctx.save();
  ctx.clip();
  const bloom = ctx.createRadialGradient(x + 22, y + 18, 2, x + 22, y + 18, 68);
  bloom.addColorStop(0, `${accentHex}34`);
  bloom.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = bloom;
  ctx.fillRect(x, y, w, h);
  ctx.restore();

  ctx.restore();
}

/**
 * Theme-adaptive Fluid Liquid Glass backdrop featuring the real UCST campus photo
 * (`/campus-ucst.jpg`) with subtle scroll parallax, soft theme-matched glass veil,
 * transition ribbons, and floating glass UI modules.
 */
function drawThemeAdaptiveStage(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  progress: number,
  timeSec: number,
  isPortrait: boolean,
  isDark: boolean,
  campusImg: HTMLImageElement | null
) {
  ctx.save();

  // 1. Base theme-adaptive sky/twilight fill
  const baseGrad = ctx.createLinearGradient(0, 0, width * 0.4, height);
  if (isDark) {
    baseGrad.addColorStop(0, '#122038');
    baseGrad.addColorStop(0.5, '#192d4d');
    baseGrad.addColorStop(1, '#12223c');
  } else {
    baseGrad.addColorStop(0, '#dbeafe');
    baseGrad.addColorStop(0.5, '#eef6ff');
    baseGrad.addColorStop(1, '#e0effe');
  }
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, 0, width, height);

  // 2. Real UCST Campus Building Photo with gentle scroll-linked parallax zoom
  if (campusImg && campusImg.complete && campusImg.naturalWidth > 0) {
    const imgRatio = campusImg.naturalWidth / campusImg.naturalHeight;
    const viewRatio = width / height;
    const zoom = 1.03 + progress * 0.11;
    let drawW: number;
    let drawH: number;
    if (viewRatio > imgRatio) {
      drawW = width * zoom;
      drawH = drawW / imgRatio;
    } else {
      drawH = height * zoom;
      drawW = drawH * imgRatio;
    }
    const offsetX = (width - drawW) * 0.5;
    const offsetY = (height - drawH) * 0.48 - progress * 24;

    ctx.save();
    ctx.globalAlpha = isDark ? 0.58 : 0.72;
    ctx.drawImage(campusImg, offsetX, offsetY, drawW, drawH);
    ctx.restore();
  }

  // 3. Soft Theme-Adaptive Liquid Glass Atmospheric Veil (keeps campus clearly visible & text ultra-readable)
  const veil = isPortrait
    ? ctx.createLinearGradient(0, 0, 0, height)
    : ctx.createLinearGradient(0, 0, width, 0);

  if (isDark) {
    if (isPortrait) {
      veil.addColorStop(0, 'rgba(18, 32, 56, 0.56)');
      veil.addColorStop(0.45, 'rgba(20, 36, 64, 0.42)');
      veil.addColorStop(1, 'rgba(16, 28, 50, 0.86)');
    } else {
      veil.addColorStop(0, 'rgba(18, 32, 56, 0.82)');
      veil.addColorStop(0.48, 'rgba(20, 36, 64, 0.54)');
      veil.addColorStop(1, 'rgba(18, 32, 56, 0.36)');
    }
  } else {
    if (isPortrait) {
      veil.addColorStop(0, 'rgba(236, 245, 255, 0.58)');
      veil.addColorStop(0.45, 'rgba(240, 247, 255, 0.38)');
      veil.addColorStop(1, 'rgba(235, 244, 255, 0.88)');
    } else {
      veil.addColorStop(0, 'rgba(238, 246, 255, 0.86)');
      veil.addColorStop(0.48, 'rgba(240, 247, 255, 0.56)');
      veil.addColorStop(1, 'rgba(236, 245, 255, 0.30)');
    }
  }
  ctx.fillStyle = veil;
  ctx.fillRect(0, 0, width, height);

  // Piecewise scene curves
  const openExit = smoothstep(0.15, 0.34, progress);
  const hubsEnter = smoothstep(0.36, 0.49, progress);
  const hubsExit = smoothstep(0.67, 0.82, progress);
  const hubsVis = clamp(hubsEnter - hubsExit, 0, 1);
  const resolveEnter = smoothstep(0.81, 0.95, progress);

  // 4. Scene 01 & 05 — Subtle Orbital Spotlight Arcs framing the 3D Crest
  const crestAlpha = clamp(1 - smoothstep(0.23, 0.37, progress) + resolveEnter, 0, 1);
  if (crestAlpha > 0.01) {
    const cx = isPortrait
      ? width * 0.5
      : width * (0.69 - openExit * 0.14 + resolveEnter * 0.12);
    const cy = isPortrait
      ? height * (0.33 - openExit * 0.04 + resolveEnter * 0.01)
      : height * (0.48 - openExit * 0.03);
    const baseR = Math.min(width, height) * (isPortrait ? 0.17 : 0.18);
    const radius = baseR * (1 - openExit * 0.2 + resolveEnter * 0.14);
    const breathe = Math.sin(timeSec * 1.4) * 3;

    ctx.save();
    ctx.globalAlpha = crestAlpha;

    ctx.strokeStyle = isDark ? 'rgba(125, 211, 252, 0.36)' : 'rgba(0, 102, 204, 0.28)';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.arc(
      cx,
      cy + breathe,
      radius * 1.32,
      progress * Math.PI * 3 + timeSec * 0.25,
      progress * Math.PI * 3 + timeSec * 0.25 + Math.PI * 1.15
    );
    ctx.stroke();

    ctx.strokeStyle = isDark ? 'rgba(250, 204, 21, 0.30)' : 'rgba(202, 138, 4, 0.26)';
    ctx.beginPath();
    ctx.arc(
      cx,
      cy + breathe,
      radius * 1.52,
      -progress * Math.PI * 2 - timeSec * 0.18,
      -progress * Math.PI * 2 - timeSec * 0.18 + Math.PI * 0.75
    );
    ctx.stroke();

    ctx.restore();
  }

  // 5. Transition Beats 02 & 04 — Fluid Liquid-Glass Sweep Ribbons
  const t1 = Math.sin(clamp((progress - 0.18) / 0.25, 0, 1) * Math.PI);
  const t2 = Math.sin(clamp((progress - 0.66) / 0.22, 0, 1) * Math.PI);
  const sweepStrength = clamp(t1 + t2, 0, 1);

  if (sweepStrength > 0.02) {
    const ribbons = isPortrait ? 7 : 10;
    for (let i = 0; i < ribbons; i++) {
      const norm = i / (ribbons - 1);
      const yMid = height * (0.16 + norm * 0.68);
      const amp = (isPortrait ? 34 : 56) * Math.sin(progress * Math.PI * 5 + i * 0.55);
      const alpha = (0.14 + (i % 3 === 0 ? 0.22 : 0.08)) * sweepStrength;

      const strokeGrad = ctx.createLinearGradient(0, yMid, width, yMid);
      strokeGrad.addColorStop(0, 'rgba(56, 189, 248, 0)');
      strokeGrad.addColorStop(
        0.35,
        isDark
          ? `rgba(56, 189, 248, ${alpha.toFixed(3)})`
          : `rgba(0, 102, 204, ${alpha.toFixed(3)})`
      );
      strokeGrad.addColorStop(
        0.7,
        isDark
          ? `rgba(255, 255, 255, ${(alpha * 1.1).toFixed(3)})`
          : `rgba(255, 255, 255, ${(alpha * 1.4).toFixed(3)})`
      );
      strokeGrad.addColorStop(1, 'rgba(0, 102, 204, 0)');

      ctx.strokeStyle = strokeGrad;
      ctx.lineWidth = i % 3 === 0 ? 2 : 1;
      ctx.beginPath();
      ctx.moveTo(-20, yMid + amp);
      ctx.bezierCurveTo(
        width * 0.32,
        yMid - amp * 1.2,
        width * 0.68,
        yMid + amp * 1.25,
        width + 20,
        yMid - amp * 0.6
      );
      ctx.stroke();
    }
  }

  // 6. Scene 03 — Four Floating Liquid-Glass Campus Modules
  if (hubsVis > 0.01) {
    const centerX = isPortrait ? width * 0.5 : width * 0.69;
    const centerY = isPortrait ? height * 0.34 : height * 0.49;
    const cardW = isPortrait ? Math.min(width * 0.43, 170) : 232;
    const cardH = isPortrait ? 92 : 118;
    const gapX = isPortrait ? cardW * 0.55 : cardW * 0.57;
    const gapY = isPortrait ? cardH * 0.60 : cardH * 0.62;

    const modules = [
      { title: 'Auto Timetable', sub: 'Zero-clash V1/V2 Engine', accent: '#0284c7', ox: -gapX, oy: -gapY, kind: 'timetable' as const },
      { title: 'Live Roll Call', sub: 'Auto Monthly % · 94.2%', accent: '#16a34a', ox: gapX, oy: -gapY, kind: 'rollcall' as const },
      { title: 'Exam Results', sub: 'Private Per-Student', accent: '#d97706', ox: -gapX, oy: gapY, kind: 'results' as const },
      { title: 'Real-Time Chat', sub: 'Batch Broadcast Ready', accent: '#2563eb', ox: gapX, oy: gapY, kind: 'chat' as const },
    ];

    modules.forEach((m, idx) => {
      const floatY = Math.sin(timeSec * 1.5 + idx * 1.4) * 3.5;
      const slideX = (1 - hubsVis) * (idx % 2 === 0 ? -36 : 36);
      const slideY = (1 - hubsVis) * (idx < 2 ? -20 : 20);
      const x = centerX + m.ox - cardW / 2 + slideX;
      const y = centerY + m.oy - cardH / 2 + slideY + floatY;

      drawGlassCard(ctx, x, y, cardW, cardH, 16, hubsVis, m.accent, isDark);

      ctx.save();
      ctx.globalAlpha = hubsVis;

      ctx.fillStyle = m.accent;
      ctx.beginPath();
      ctx.arc(x + 16, y + 20, 3.8, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = isDark ? '#f8fafc' : '#0f172a';
      ctx.font = `600 ${isPortrait ? 12.5 : 14.5}px Inter, -apple-system, sans-serif`;
      ctx.fillText(m.title, x + 28, y + 24);

      ctx.fillStyle = isDark ? '#cbd5e1' : '#475569';
      ctx.font = `400 ${isPortrait ? 10 : 11.5}px Inter, -apple-system, sans-serif`;
      ctx.fillText(m.sub, x + 16, y + (isPortrait ? 43 : 48));

      const uiY = y + (isPortrait ? 56 : 66);
      const uiW = cardW - 32;
      if (m.kind === 'timetable') {
        const cols = 5;
        const cellW = (uiW - (cols - 1) * 4) / cols;
        for (let c = 0; c < cols; c++) {
          ctx.fillStyle = c % 2 === 0 ? 'rgba(2, 132, 199, 0.38)' : (isDark ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.10)');
          ctx.beginPath();
          ctx.roundRect(x + 16 + c * (cellW + 4), uiY, cellW, isPortrait ? 10 : 13, 3);
          ctx.fill();
        }
      } else if (m.kind === 'rollcall') {
        ctx.fillStyle = isDark ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.10)';
        ctx.beginPath();
        ctx.roundRect(x + 16, uiY + 6, uiW, 8, 99);
        ctx.fill();
        ctx.fillStyle = '#22c55e';
        ctx.beginPath();
        ctx.roundRect(x + 16, uiY + 6, uiW * 0.91, 8, 99);
        ctx.fill();
      } else if (m.kind === 'results') {
        ctx.fillStyle = 'rgba(234, 179, 8, 0.18)';
        ctx.beginPath();
        ctx.roundRect(x + 16, uiY + 2, uiW, isPortrait ? 20 : 24, 8);
        ctx.fill();
        ctx.fillStyle = isDark ? '#fde68a' : '#92400e';
        ctx.font = `600 ${isPortrait ? 9.5 : 11}px Inter, -apple-system, sans-serif`;
        ctx.fillText('4th Year · Confidential', x + 26, uiY + (isPortrait ? 15 : 18));
      } else {
        ctx.fillStyle = 'rgba(37, 99, 235, 0.24)';
        ctx.beginPath();
        ctx.roundRect(x + 16, uiY, uiW * 0.72, isPortrait ? 10 : 12, 6);
        ctx.fill();
      }

      ctx.restore();
    });
  }

  ctx.restore();
}

export default function CinematicScrollStage({ lang, onOpenLogin }: CinematicScrollStageProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const campusImgRef = useRef<HTMLImageElement | null>(null);
  const frameCacheRef = useRef<Map<number, ImageBitmap | HTMLImageElement>>(new Map());
  const manifestRef = useRef<SequenceManifest | null>(null);

  const targetProgressRef = useRef(0);
  const smoothProgressRef = useRef(0);
  const isDarkRef = useRef(false);

  const [progress, setProgress] = useState(0);
  const [isMobile, setIsMobile] = useState(false);
  const [isDark, setIsDark] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);

  // Track active theme (`ocean-light` vs `ocean-dark`) live
  useEffect(() => {
    const syncTheme = () => {
      const dark = document.documentElement.dataset.theme === 'ocean-dark';
      isDarkRef.current = dark;
      setIsDark(dark);
    };
    syncTheme();
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  // Detect breakpoint and reduced-motion preference
  useEffect(() => {
    const mqMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const mqMobile = window.matchMedia(`(max-width: ${STORY_MEDIA_CONFIG.mobileBreakpointPx - 1}px)`);

    const syncPrefs = () => {
      setReducedMotion(mqMotion.matches);
      setIsMobile(mqMobile.matches);
    };
    syncPrefs();

    mqMotion.addEventListener('change', syncPrefs);
    mqMobile.addEventListener('change', syncPrefs);
    return () => {
      mqMotion.removeEventListener('change', syncPrefs);
      mqMobile.removeEventListener('change', syncPrefs);
    };
  }, []);

  // Load real UCST campus photo background once
  useEffect(() => {
    const img = new Image();
    img.src = '/campus-ucst.jpg';
    img.onload = () => {
      campusImgRef.current = img;
    };
  }, []);

  // Optional external WebP sequence loader
  useEffect(() => {
    if (!STORY_MEDIA_CONFIG.enableExternalSequence || reducedMotion) return;
    const controller = new AbortController();
    const variant = isMobile ? STORY_MEDIA_CONFIG.mobile : STORY_MEDIA_CONFIG.desktop;
    frameCacheRef.current.forEach((bmp) => {
      if ('close' in bmp && typeof bmp.close === 'function') bmp.close();
    });
    frameCacheRef.current.clear();
    manifestRef.current = null;
    fetch(variant.manifestUrl, { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: SequenceManifest | null) => {
        if (data && data.frameCount > 0) manifestRef.current = data;
      })
      .catch(() => {});
    return () => controller.abort();
  }, [isMobile, reducedMotion]);

  // Native scroll listener (no scroll hijacking)
  useEffect(() => {
    if (reducedMotion) return;
    const onScroll = () => {
      const el = containerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const travel = Math.max(1, el.offsetHeight - window.innerHeight);
      const scrolled = clamp(-rect.top, 0, travel);
      targetProgressRef.current = scrolled / travel;
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, [reducedMotion]);

  // Continuous 60fps liquid-inertia render loop
  useEffect(() => {
    if (reducedMotion) return;
    let rafId = 0;
    const startMs = performance.now();

    const tick = (nowMs: number) => {
      const target = targetProgressRef.current;
      const cur = smoothProgressRef.current;
      const next = cur + (target - cur) * 0.14;
      smoothProgressRef.current = Math.abs(target - next) < 0.0004 ? target : next;

      setProgress((prev) => (Math.abs(prev - smoothProgressRef.current) > 0.0015 ? smoothProgressRef.current : prev));

      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          const dpr = Math.min(window.devicePixelRatio || 1, 2);
          const width = canvas.clientWidth || window.innerWidth;
          const height = canvas.clientHeight || window.innerHeight;
          const targetW = Math.round(width * dpr);
          const targetH = Math.round(height * dpr);
          if (canvas.width !== targetW || canvas.height !== targetH) {
            canvas.width = targetW;
            canvas.height = targetH;
          }
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

          drawThemeAdaptiveStage(
            ctx,
            width,
            height,
            smoothProgressRef.current,
            (nowMs - startMs) / 1000,
            isMobile,
            isDarkRef.current,
            campusImgRef.current
          );
        }
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isMobile, reducedMotion]);

  // Reduced-motion static composed hero
  if (reducedMotion) {
    const opening = STORY_BEATS[0];
    return (
      <section
        id="story"
        className="relative min-h-[84vh] w-full flex items-center pt-24 pb-16 px-6 lg:px-12 overflow-hidden"
        style={{
          backgroundImage: `url('/campus-ucst.jpg')`,
          backgroundSize: 'cover',
          backgroundPosition: 'center',
          color: 'var(--text)',
        }}
      >
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            background: isDark
              ? 'linear-gradient(95deg, rgba(18, 32, 56, 0.84) 0%, rgba(20, 36, 64, 0.56) 60%, rgba(18, 32, 56, 0.42) 100%)'
              : 'linear-gradient(95deg, rgba(238, 246, 255, 0.88) 0%, rgba(240, 247, 255, 0.60) 60%, rgba(236, 245, 255, 0.36) 100%)',
          }}
        />
        <div className="relative z-10 max-w-[1200px] mx-auto w-full grid grid-cols-1 lg:grid-cols-[1.2fr_0.8fr] gap-10 items-center">
          <div>
            <p
              className="text-[11px] font-semibold uppercase tracking-[0.09em] mb-3"
              style={{ color: 'var(--primary)' }}
            >
              {opening.eyebrow?.[lang]}
            </p>
            <h1 className="text-[38px] sm:text-[54px] font-semibold tracking-[-0.035em] leading-[1.06]">
              {opening.heading?.[lang]}
            </h1>
            <p className="mt-5 text-[15.5px] sm:text-[17px] max-w-xl leading-relaxed" style={{ color: 'var(--text-light)' }}>
              {opening.body?.[lang]}
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={onOpenLogin}
                className="btn btn-primary rounded-full h-12 px-7 text-[15px]"
              >
                {opening.ctaLabel?.[lang]} <ArrowRight size={16} />
              </button>
              <a href="#why" className="btn btn-outline rounded-full h-12 px-6 text-[15px]">
                {lang === 'my' ? 'စနစ်အကြောင်း ဖတ်ရန်' : 'Explore System'}
              </a>
            </div>
          </div>
          <div className="flex justify-center">
            <img
              src={STORY_BRAND.crestPath}
              alt={`${STORY_BRAND.institution} Crest`}
              className="w-36 h-36 sm:w-44 sm:h-44 object-contain"
            />
          </div>
        </div>
      </section>
    );
  }

  const travelVh = isMobile
    ? STORY_MEDIA_CONFIG.mobile.scrollTravelVh
    : STORY_MEDIA_CONFIG.desktop.scrollTravelVh;

  const activeBeatIndex = STORY_BEATS.findIndex(
    (b) => progress >= b.range[0] && progress <= b.range[1]
  );

  return (
    <section
      id="story"
      ref={containerRef}
      className="relative w-full"
      style={{ height: `calc(100dvh + ${travelVh}vh)`, color: 'var(--text)' }}
      aria-label="UniConnect campus visual story"
    >
      {/* Pinned Full-Bleed Theme-Adaptive Campus + Liquid Glass Stage */}
      <div className="sticky top-0 h-[100dvh] w-full overflow-hidden">
        <canvas
          ref={canvasRef}
          className="absolute inset-0 w-full h-full block"
          aria-hidden="true"
        />

        {/* Real-Time WebGL 3D UCST_Crest_3D.glb + Floating 3D Campus Props */}
        <Crest3DCanvas progressRef={smoothProgressRef} isMobile={isMobile} />

        {/* Semantic HTML Overlay Layers */}
        <div className="relative z-10 h-full max-w-[1280px] mx-auto px-5 sm:px-8 lg:px-12">
          {STORY_BEATS.map((beat) => {
            if (beat.isTransition) return null;
            const opacity = beatOpacity(beat, progress);
            const interactive = opacity > 0.45;
            const translateY = (1 - opacity) * 20;

            return (
              <div
                key={beat.id}
                aria-hidden={!interactive}
                className={`absolute inset-x-5 sm:inset-x-8 lg:inset-x-12 flex flex-col justify-end md:justify-center pb-20 md:pb-0 pt-24 md:pt-32 inset-y-0 transition-opacity duration-150 ${
                  interactive ? 'pointer-events-auto' : 'pointer-events-none'
                }`}
                style={{
                  opacity,
                  transform: `translate3d(0, ${translateY.toFixed(1)}px, 0)`,
                }}
              >
                <div className="max-w-[540px]">
                  {beat.eyebrow && (
                    <div
                      className="hidden sm:inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full backdrop-blur-xl text-[11px] font-semibold uppercase tracking-[0.08em] mb-4"
                      style={{
                        background: 'var(--glass-bg)',
                        border: '1px solid var(--glass-border)',
                        color: 'var(--primary)',
                        boxShadow: 'var(--shadow-sm)',
                      }}
                    >
                      <span
                        className="w-1.5 h-1.5 rounded-full"
                        style={{ background: 'var(--primary)' }}
                      />
                      {beat.eyebrow[lang]}
                    </div>
                  )}

                  <h1
                    className={
                      lang === 'my'
                        ? 'text-[28px] sm:text-[40px] lg:text-[46px] font-semibold leading-[1.48] tracking-normal'
                        : 'text-[34px] sm:text-[50px] lg:text-[58px] font-semibold tracking-[-0.035em] leading-[1.08]'
                    }
                    style={{ color: 'var(--text)' }}
                  >
                    {isMobile
                      ? beat.mobileHeading?.[lang] || beat.heading?.[lang]
                      : beat.heading?.[lang]}
                  </h1>

                  {beat.body && (
                    <p
                      className={`mt-4 text-[14px] sm:text-[15.5px] leading-[1.7] max-w-[46ch] ${
                        beat.id === 'opening' ? 'hidden sm:block' : 'block'
                      }`}
                      style={{ color: 'var(--text-light)' }}
                    >
                      {beat.body[lang]}
                    </p>
                  )}

                  {beat.ctaLabel && beat.ctaHref && (
                    <div className="mt-6 sm:mt-8 flex flex-wrap items-center gap-3">
                      <button
                        type="button"
                        onClick={onOpenLogin}
                        tabIndex={interactive ? 0 : -1}
                        className="btn btn-primary rounded-full min-h-[46px] px-7 text-[15px]"
                      >
                        {beat.ctaLabel[lang]}
                        <ArrowRight size={16} />
                      </button>
                      {beat.id === 'opening' && (
                        <a
                          href="#why"
                          tabIndex={interactive ? 0 : -1}
                          className="hidden sm:inline-flex items-center justify-center gap-2 min-h-[46px] px-6 rounded-full backdrop-blur-xl text-[14.5px] font-medium transition-colors"
                          style={{
                            background: 'var(--glass-bg)',
                            border: '1px solid var(--glass-border)',
                            color: 'var(--text)',
                            boxShadow: 'var(--shadow-sm)',
                          }}
                        >
                          {lang === 'my' ? 'စနစ်အကြောင်း လေ့လာရန်' : 'Explore Architecture'}
                        </a>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Bottom Theme-Adaptive Liquid Glass HUD */}
        <div
          className="absolute bottom-0 inset-x-0 z-20 px-5 sm:px-8 lg:px-12 pb-5 flex items-center justify-between gap-4 pointer-events-none"
          style={{ paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom, 0px))' }}
        >
          <div
            className="inline-flex items-center gap-3 px-3.5 py-2 rounded-full backdrop-blur-xl text-[11px] font-medium uppercase tracking-[0.08em]"
            style={{
              background: 'var(--glass-bg)',
              border: '1px solid var(--glass-border)',
              color: 'var(--text)',
              boxShadow: 'var(--shadow-sm)',
            }}
          >
            {progress < 0.08 ? (
              <span className="inline-flex items-center gap-1.5">
                <ChevronDown size={14} className="animate-bounce" />
                {lang === 'my' ? 'အောက်သို့ Scroll ဆွဲပါ' : 'Scroll to explore'}
              </span>
            ) : (
              <span className="tabular-nums">
                {STORY_BEATS[Math.max(0, activeBeatIndex)]?.sceneNumber ?? '01'} / 05
              </span>
            )}
            <div
              className="hidden sm:block w-24 h-[3px] rounded-full overflow-hidden"
              style={{ background: 'var(--divider)' }}
            >
              <div
                className="h-full transition-all duration-75"
                style={{ width: `${Math.round(progress * 100)}%`, background: 'var(--primary)' }}
              />
            </div>
          </div>

          <button
            type="button"
            onClick={onOpenLogin}
            className="pointer-events-auto inline-flex items-center gap-1.5 min-h-[38px] px-4 rounded-full text-[12px] font-medium backdrop-blur-xl transition-colors cursor-pointer"
            style={{
              background: 'var(--glass-bg)',
              border: '1px solid var(--glass-border)',
              color: 'var(--text)',
              boxShadow: 'var(--shadow-sm)',
            }}
          >
            {lang === 'my' ? 'Sign In ပြုလုပ်ရန်' : 'Sign In'}
            <ArrowDown size={13} />
          </button>
        </div>
      </div>
    </section>
  );
}
