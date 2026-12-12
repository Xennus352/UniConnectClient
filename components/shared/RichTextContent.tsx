'use client';

import { useMemo, useState } from 'react';

const ALLOWED_TAGS = new Set([
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'strike',
  'mark',
  'font',
  'h1',
  'h2',
  'h3',
  'p',
  'div',
  'br',
  'ul',
  'ol',
  'li',
  'blockquote',
  'hr',
  'span',
  'img',
]);

const SAFE_COLOR_RE =
  /^(#[0-9a-f]{3,8}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)|rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d+)\s*\)|hsl\([^)]+\)|transparent|inherit|[a-z]{3,20})$/i;

function isSafeColor(val: string | null | undefined): boolean {
  if (!val) return false;
  const trimmed = val.trim();
  return trimmed.length > 0 && trimmed.length <= 48 && SAFE_COLOR_RE.test(trimmed);
}

function isSafeImgSrc(src: string | null | undefined): boolean {
  if (!src) return false;
  const trimmed = src.trim();
  return (
    /^data:image\/(png|jpeg|jpg|gif|webp);base64,/i.test(trimmed) ||
    /^https?:\/\//i.test(trimmed) ||
    trimmed.startsWith('/')
  );
}

/**
 * Lightweight client-side HTML sanitizer that keeps only safe formatting tags,
 * safe inline colors/highlights, and safe images while stripping scripts,
 * event handlers, and unsafe URLs.
 */
export function sanitizeRichHtml(input: string): string {
  if (typeof window === 'undefined') {
    return input.replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '');
  }
  const parser = new DOMParser();
  const doc = parser.parseFromString(input, 'text/html');

  const cleanNode = (node: Node): Node | null => {
    if (node.nodeType === Node.TEXT_NODE) {
      return document.createTextNode(node.textContent ?? '');
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;

    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();

    if (tag === 'script' || tag === 'style' || tag === 'iframe' || tag === 'object') {
      return null;
    }

    if (!ALLOWED_TAGS.has(tag)) {
      const frag = document.createDocumentFragment();
      el.childNodes.forEach((child) => {
        const cleaned = cleanNode(child);
        if (cleaned) frag.appendChild(cleaned);
      });
      return frag;
    }

    if (tag === 'img') {
      const src = el.getAttribute('src');
      if (!isSafeImgSrc(src)) return null;
      const img = document.createElement('img');
      img.setAttribute('src', src!.trim());
      img.setAttribute('alt', (el.getAttribute('alt') ?? 'Announcement image').slice(0, 120));
      img.style.maxWidth = '100%';
      img.style.maxHeight = '420px';
      img.style.borderRadius = '14px';
      img.style.margin = '10px 0';
      img.style.display = 'block';
      img.style.objectFit = 'contain';
      return img;
    }

    const out = document.createElement(tag === 'font' ? 'span' : tag);

    // Preserve safe text color (from style or legacy <font color="...">)
    const colorVal = el.style?.color || el.getAttribute('color');
    if (isSafeColor(colorVal)) {
      out.style.color = colorVal!.trim();
    }

    // Preserve safe highlight / background color
    const bgVal = el.style?.backgroundColor;
    if (isSafeColor(bgVal) && bgVal!.trim().toLowerCase() !== 'transparent') {
      out.style.backgroundColor = bgVal!.trim();
      out.style.borderRadius = '4px';
      out.style.padding = '1px 4px';
    }

    if (tag === 'mark' && !out.style.backgroundColor) {
      out.style.backgroundColor = 'rgba(250, 204, 21, 0.35)';
      out.style.borderRadius = '4px';
      out.style.padding = '1px 4px';
    }

    el.childNodes.forEach((child) => {
      const cleaned = cleanNode(child);
      if (cleaned) out.appendChild(cleaned);
    });
    return out;
  };

  const container = document.createElement('div');
  doc.body.childNodes.forEach((child) => {
    const cleaned = cleanNode(child);
    if (cleaned) container.appendChild(cleaned);
  });
  return container.innerHTML;
}

/**
 * Safely truncates sanitized HTML to `maxChars` visible characters while
 * keeping tags balanced and valid.
 */
function truncateRichHtml(safeHtml: string, maxChars: number): { html: string; truncated: boolean } {
  if (typeof window === 'undefined') {
    return { html: safeHtml, truncated: false };
  }
  const parser = new DOMParser();
  const doc = parser.parseFromString(safeHtml, 'text/html');
  const fullText = doc.body.textContent ?? '';
  const hasImg = Boolean(doc.body.querySelector('img'));

  if (Array.from(fullText).length <= maxChars && !hasImg) {
    return { html: safeHtml, truncated: false };
  }
  if (Array.from(fullText).length <= maxChars) {
    return { html: safeHtml, truncated: false };
  }

  let remaining = maxChars;
  let truncated = false;

  const cloneTruncated = (node: Node): Node | null => {
    if (remaining <= 0) {
      truncated = true;
      return null;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      const chars = Array.from(node.textContent ?? '');
      if (chars.length <= remaining) {
        remaining -= chars.length;
        return document.createTextNode(node.textContent ?? '');
      }
      const slice = chars.slice(0, remaining).join('').trimEnd();
      remaining = 0;
      truncated = true;
      return document.createTextNode(`${slice}…`);
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;

    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();
    if (tag === 'img' || tag === 'hr') {
      // Defer embedded media/dividers until expanded if text is long
      truncated = true;
      return null;
    }

    const out = el.cloneNode(false) as HTMLElement;
    for (const child of Array.from(el.childNodes)) {
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const c = cloneTruncated(child);
      if (c) out.appendChild(c);
    }
    return out;
  };

  const container = document.createElement('div');
  for (const child of Array.from(doc.body.childNodes)) {
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const c = cloneTruncated(child);
    if (c) container.appendChild(c);
  }

  return { html: container.innerHTML, truncated };
}

const HAS_HTML_TAG =
  /<(b|strong|i|em|u|s|strike|mark|font|h1|h2|h3|p|div|br|ul|ol|li|blockquote|hr|span|img)\b[^>]*>/i;

export default function RichTextContent({
  content,
  maxChars,
}: {
  content: string;
  maxChars?: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const isHtml = useMemo(() => HAS_HTML_TAG.test(content), [content]);
  const safeHtml = useMemo(() => (isHtml ? sanitizeRichHtml(content) : ''), [content, isHtml]);

  const truncatedHtmlResult = useMemo(() => {
    if (!isHtml || !maxChars || expanded) return { html: safeHtml, truncated: false };
    return truncateRichHtml(safeHtml, maxChars);
  }, [isHtml, safeHtml, maxChars, expanded]);

  const plainChars = useMemo(() => (isHtml ? [] : Array.from(content)), [isHtml, content]);
  const plainNeedsTruncate = !isHtml && Boolean(maxChars) && plainChars.length > (maxChars ?? Infinity);
  const visiblePlain =
    plainNeedsTruncate && !expanded
      ? `${plainChars.slice(0, maxChars).join('').trimEnd()}…`
      : content;

  const showToggle = isHtml
    ? Boolean(maxChars) && (truncatedHtmlResult.truncated || expanded)
    : plainNeedsTruncate;

  const toggleButton = showToggle ? (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        setExpanded((prev) => !prev);
      }}
      className="inline-flex items-center mt-1.5 text-xs font-semibold cursor-pointer border-none bg-transparent p-0 hover:underline"
      style={{ color: 'var(--primary)' }}
    >
      {expanded ? 'See less' : 'See more'}
    </button>
  ) : null;

  if (!isHtml) {
    return (
      <div style={{ marginTop: 6 }}>
        <div
          style={{
            fontSize: 15.5,
            color: 'var(--text)',
            lineHeight: 1.68,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >
          {visiblePlain}
        </div>
        {toggleButton}
      </div>
    );
  }

  return (
    <div style={{ marginTop: 6 }}>
      <div
        className="rich-announcement"
        style={{
          fontSize: 15.5,
          color: 'var(--text)',
          lineHeight: 1.68,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}
        dangerouslySetInnerHTML={{
          __html: expanded || !maxChars ? safeHtml : truncatedHtmlResult.html,
        }}
      />
      {toggleButton}
    </div>
  );
}
