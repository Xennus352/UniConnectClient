'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Megaphone,
  Plus,
  X,
  Bold,
  Italic,
  Underline,
  Heading2,
  List,
  ListOrdered,
  Minus,
  Quote,
  Image as ImageIcon,
  Eye,
  Edit3,
  Send,
  Loader2,
  RemoveFormatting,
  Palette,
  Highlighter,
} from 'lucide-react';
import { toast } from 'sonner';
import FeedPost from './FeedPost';
import RichTextContent, { sanitizeRichHtml } from './RichTextContent';
import { useAnnouncementPosts } from '@/lib/hooks';
import { useSession } from './session';

const QUICK_EMOJIS = ['📢', '🎓', '📅', '⚠️', '✅', '📍', '📝', '🎉'];

const TEXT_COLORS = [
  { label: 'Default', value: 'default', swatch: 'var(--text)' },
  { label: 'Ocean Blue', value: '#0284c7', swatch: '#0284c7' },
  { label: 'Indigo', value: '#4f46e5', swatch: '#4f46e5' },
  { label: 'Emerald', value: '#059669', swatch: '#059669' },
  { label: 'Amber', value: '#d97706', swatch: '#d97706' },
  { label: 'Rose', value: '#e11d48', swatch: '#e11d48' },
  { label: 'Violet', value: '#7c3aed', swatch: '#7c3aed' },
  { label: 'Slate', value: '#475569', swatch: '#475569' },
];

const HIGHLIGHT_COLORS = [
  { label: 'No Highlight', value: 'transparent', swatch: 'transparent' },
  { label: 'Sunshine', value: '#fef08a', swatch: '#fef08a' },
  { label: 'Mint', value: '#bbf7d0', swatch: '#bbf7d0' },
  { label: 'Sky', value: '#bae6fd', swatch: '#bae6fd' },
  { label: 'Blush', value: '#fecdd3', swatch: '#fecdd3' },
  { label: 'Lavender', value: '#e9d5ff', swatch: '#e9d5ff' },
  { label: 'Peach', value: '#fed7aa', swatch: '#fed7aa' },
];

interface ActiveFormats {
  h2: boolean;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  ul: boolean;
  ol: boolean;
  quote: boolean;
  textColor: string | null;
  highlightColor: string | null;
}

const EMPTY_FORMATS: ActiveFormats = {
  h2: false,
  bold: false,
  italic: false,
  underline: false,
  ul: false,
  ol: false,
  quote: false,
  textColor: null,
  highlightColor: null,
};

function compressImageToDataUrl(file: File, maxDim = 1200): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read image'));
    reader.onload = () => {
      const rawUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!rawUrl) {
        reject(new Error('Empty image'));
        return;
      }
      const img = new window.Image();
      img.onload = () => {
        const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
        if (scale >= 1 && file.size <= 450 * 1024) {
          resolve(rawUrl);
          return;
        }
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(rawUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/webp', 0.85));
      };
      img.onerror = () => resolve(rawUrl);
      img.src = rawUrl;
    };
    reader.readAsDataURL(file);
  });
}

export default function AnnouncementsSection() {
  const { posts, loading, hasError, refresh } = useAnnouncementPosts();
  const { user: session } = useSession();

  const canCreate =
    session?.role === 'admin' ||
    session?.role === 'student-affair' ||
    session?.role === 'lecturer';

  const [composerOpen, setComposerOpen] = useState(false);
  const [editorMode, setEditorMode] = useState<'write' | 'preview'>('write');
  const [title, setTitle] = useState('');
  const [htmlBody, setHtmlBody] = useState('');
  const [plainLength, setPlainLength] = useState(0);
  const [image, setImage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [activeFormats, setActiveFormats] = useState<ActiveFormats>(EMPTY_FORMATS);
  const [openPicker, setOpenPicker] = useState<'color' | 'highlight' | null>(null);

  const editorRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const syncFromEditor = useCallback(() => {
    const el = editorRef.current;
    if (!el) return;
    setHtmlBody(el.innerHTML);
    setPlainLength((el.textContent ?? '').length);
  }, []);

  const refreshActiveFormats = useCallback(() => {
    const el = editorRef.current;
    if (!el || typeof window === 'undefined') return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;

    const anchor = sel.anchorNode;
    if (!anchor || !el.contains(anchor)) return;

    // Walk up from anchorNode to editorRef to detect block & inline ancestors reliably
    let h2 = false;
    let quote = false;
    let textColor: string | null = null;
    let highlightColor: string | null = null;

    let node: Node | null = anchor.nodeType === Node.TEXT_NODE ? anchor.parentElement : anchor;
    while (node && node !== el) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        const htmlEl = node as HTMLElement;
        const tag = htmlEl.tagName.toLowerCase();
        if (tag === 'h1' || tag === 'h2' || tag === 'h3') h2 = true;
        if (tag === 'blockquote') quote = true;
        if (!textColor) {
          const c = htmlEl.style?.color || htmlEl.getAttribute('color');
          if (c && c !== 'inherit' && c !== 'initial') textColor = c;
        }
        if (!highlightColor) {
          const bg = htmlEl.style?.backgroundColor;
          if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'initial') {
            highlightColor = bg;
          } else if (tag === 'mark') {
            highlightColor = '#fef08a';
          }
        }
      }
      node = node.parentNode;
    }

    let bold = false;
    let italic = false;
    let underline = false;
    let ul = false;
    let ol = false;
    try {
      bold = document.queryCommandState('bold');
      italic = document.queryCommandState('italic');
      underline = document.queryCommandState('underline');
      ul = document.queryCommandState('insertUnorderedList');
      ol = document.queryCommandState('insertOrderedList');
      const block = (document.queryCommandValue('formatBlock') || '').toLowerCase().replace(/[<>]/g, '');
      if (block === 'h1' || block === 'h2' || block === 'h3') h2 = true;
      if (block === 'blockquote') quote = true;
    } catch {
      // Ignore queryCommandState exceptions in restricted contexts
    }

    setActiveFormats({
      h2,
      bold,
      italic,
      underline,
      ul,
      ol,
      quote,
      textColor,
      highlightColor,
    });
  }, []);

  // Sync editor DOM when switching back from Preview -> Write
  useEffect(() => {
    if (composerOpen && editorMode === 'write' && editorRef.current) {
      if (editorRef.current.innerHTML !== htmlBody) {
        editorRef.current.innerHTML = htmlBody;
      }
    }
  }, [composerOpen, editorMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // Track selection changes for live toolbar highlighting
  useEffect(() => {
    if (!composerOpen || editorMode !== 'write') return;
    const onSelectionChange = () => refreshActiveFormats();
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, [composerOpen, editorMode, refreshActiveFormats]);

  useEffect(() => {
    if (!composerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        if (openPicker) {
          setOpenPicker(null);
        } else {
          setComposerOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [composerOpen, submitting, openPicker]);

  /** Real WYSIWYG rich-text command runner */
  const execCmd = (command: string, value?: string) => {
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    document.execCommand('styleWithCSS', false, 'true');
    document.execCommand(command, false, value);
    syncFromEditor();
    refreshActiveFormats();
  };

  /** Toggle block formats (H2 / Blockquote) cleanly back to normal paragraph */
  const toggleBlock = (blockTag: 'h2' | 'blockquote') => {
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    const isCurrentlyActive = blockTag === 'h2' ? activeFormats.h2 : activeFormats.quote;
    document.execCommand('formatBlock', false, isCurrentlyActive ? 'p' : blockTag);
    syncFromEditor();
    refreshActiveFormats();
  };

  /** Reliably insert a visible horizontal divider and place cursor on a new line below */
  const insertDivider = () => {
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    const ok = document.execCommand('insertHTML', false, '<hr /><p><br></p>');
    if (!ok) {
      el.insertAdjacentHTML('beforeend', '<hr /><p><br></p>');
    }
    syncFromEditor();
    refreshActiveFormats();
  };

  /** Clear ALL formatting (inline styles, colors, highlights, AND block tags like H2/Quote) */
  const clearFormatting = () => {
    const el = editorRef.current;
    if (!el) return;
    el.focus();

    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
      // 1. Strip inline bold/italic/underline/font/color
      document.execCommand('removeFormat', false);
      // 2. Reset block heading or blockquote back to plain paragraph
      document.execCommand('formatBlock', false, 'p');
      // 3. Clear highlight/background color explicitly
      try {
        document.execCommand('hiliteColor', false, 'transparent');
      } catch {
        // Fallback for browsers using backColor
      }
      // 4. Unwrap any remaining inline color/background on direct ancestor spans/marks
      const anchorEl =
        sel.anchorNode?.nodeType === Node.TEXT_NODE
          ? sel.anchorNode.parentElement
          : (sel.anchorNode as HTMLElement | null);
      if (anchorEl && anchorEl !== el && el.contains(anchorEl)) {
        anchorEl.style.removeProperty('color');
        anchorEl.style.removeProperty('background-color');
      }
    }

    setOpenPicker(null);
    syncFromEditor();
    refreshActiveFormats();
  };

  const applyTextColor = (color: string) => {
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    if (color === 'default') {
      document.execCommand('removeFormat', false);
    } else {
      document.execCommand('styleWithCSS', false, 'true');
      document.execCommand('foreColor', false, color);
    }
    setOpenPicker(null);
    syncFromEditor();
    refreshActiveFormats();
  };

  const applyHighlightColor = (color: string) => {
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    document.execCommand('styleWithCSS', false, 'true');
    const ok = document.execCommand('hiliteColor', false, color);
    if (!ok) {
      document.execCommand('backColor', false, color);
    }
    setOpenPicker(null);
    syncFromEditor();
    refreshActiveFormats();
  };

  const insertEmoji = (emoji: string) => {
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    document.execCommand('insertText', false, `${emoji} `);
    syncFromEditor();
    refreshActiveFormats();
  };

  /** Support pasting screenshots/images directly into Write mode */
  const handleEditorPaste = async (e: React.ClipboardEvent<HTMLDivElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageItem = items.find((item) => item.type.startsWith('image/'));
    if (!imageItem) return;

    e.preventDefault();
    const file = imageItem.getAsFile();
    if (!file) return;

    try {
      const dataUrl = await compressImageToDataUrl(file);
      const el = editorRef.current;
      if (!el) return;
      el.focus();
      const imgHtml = `<img src="${dataUrl}" alt="Pasted image" style="max-width:100%;max-height:360px;border-radius:14px;margin:10px 0;display:block;object-fit:contain;" /><p><br></p>`;
      const ok = document.execCommand('insertHTML', false, imgHtml);
      if (!ok) {
        el.insertAdjacentHTML('beforeend', imgHtml);
      }
      syncFromEditor();
    } catch {
      toast.error('Could not paste image.');
    }
  };

  const handleImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) {
      toast.error('Please choose an image under 4 MB.');
      return;
    }
    void compressImageToDataUrl(file)
      .then((dataUrl) => setImage(dataUrl))
      .catch(() => toast.error('Could not load image.'));
    e.target.value = '';
  };

  const composedHtml = useMemo(() => {
    const t = title.trim();
    const safeBody = sanitizeRichHtml(htmlBody).trim();
    const escapedTitle = t
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    if (t && safeBody) return `<h2>📢 ${escapedTitle}</h2>${safeBody}`;
    if (t) return `<h2>📢 ${escapedTitle}</h2>`;
    return safeBody;
  }, [title, htmlBody]);

  const hasEmbeddedMedia = htmlBody.includes('<img') || htmlBody.includes('<hr') || htmlBody.includes('<li');
  const hasContent = title.trim().length > 0 || plainLength > 0 || hasEmbeddedMedia || Boolean(image);

  const handlePublish = async () => {
    if (!hasContent) {
      toast.error('Write an announcement or attach an image first.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: composedHtml,
          image,
          tags: [{ label: 'Announcement', color: 'badge-info', emoji: '📢' }],
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.message || 'Failed to publish announcement');
      }
      toast.success('Official announcement published!');
      setTitle('');
      setHtmlBody('');
      setPlainLength(0);
      setImage(null);
      setActiveFormats(EMPTY_FORMATS);
      setOpenPicker(null);
      setEditorMode('write');
      setComposerOpen(false);
      refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not publish announcement');
    } finally {
      setSubmitting(false);
    }
  };

  const toolbarButtons = [
    { id: 'h2', icon: Heading2, label: 'Heading (H2)', active: activeFormats.h2, action: () => toggleBlock('h2') },
    { id: 'bold', icon: Bold, label: 'Bold', active: activeFormats.bold, action: () => execCmd('bold') },
    { id: 'italic', icon: Italic, label: 'Italic', active: activeFormats.italic, action: () => execCmd('italic') },
    { id: 'underline', icon: Underline, label: 'Underline', active: activeFormats.underline, action: () => execCmd('underline') },
    { id: 'ul', icon: List, label: 'Bullet List', active: activeFormats.ul, action: () => execCmd('insertUnorderedList') },
    { id: 'ol', icon: ListOrdered, label: 'Numbered List', active: activeFormats.ol, action: () => execCmd('insertOrderedList') },
    { id: 'quote', icon: Quote, label: 'Callout Quote', active: activeFormats.quote, action: () => toggleBlock('blockquote') },
    { id: 'hr', icon: Minus, label: 'Divider Line', active: false, action: () => insertDivider() },
    { id: 'clear', icon: RemoveFormatting, label: 'Clear Formatting', active: false, action: () => clearFormatting() },
  ];

  const modalNode =
    typeof document !== 'undefined'
      ? createPortal(
          <AnimatePresence>
            {composerOpen && (
              <motion.div
                key="announcement-modal-backdrop"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.18 }}
                onClick={() => {
                  if (!submitting) {
                    setOpenPicker(null);
                    setComposerOpen(false);
                  }
                }}
                className="fixed inset-0 flex items-center justify-center"
                style={{
                  position: 'fixed',
                  inset: 0,
                  zIndex: 9999,
                  padding: 'clamp(10px, 2.5vw, 28px)',
                  background: 'rgba(15, 23, 42, 0.56)',
                  backdropFilter: 'blur(12px)',
                  WebkitBackdropFilter: 'blur(12px)',
                }}
                role="dialog"
                aria-modal="true"
                aria-label="Create official announcement"
              >
                <motion.div
                  key="announcement-modal-box"
                  initial={{ opacity: 0, scale: 0.94, y: 20 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.95, y: 12 }}
                  transition={{ type: 'spring', stiffness: 360, damping: 28 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (openPicker) setOpenPicker(null);
                  }}
                  className="flex flex-col overflow-hidden"
                  style={{
                    width: 'min(96vw, 1080px)',
                    height: 'min(92dvh, 840px)',
                    maxWidth: '96vw',
                    maxHeight: '94dvh',
                    borderRadius: '26px',
                    background: 'var(--modal-bg)',
                    backdropFilter: 'saturate(210%) blur(32px)',
                    WebkitBackdropFilter: 'saturate(210%) blur(32px)',
                    border: '1px solid var(--glass-border)',
                    boxShadow: 'var(--shadow-lg)',
                  }}
                >
                  {/* Modal Header */}
                  <div
                    className="flex items-center justify-between gap-3 px-5 py-4 border-b shrink-0"
                    style={{ borderColor: 'var(--divider)' }}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span
                        className="w-10 h-10 rounded-2xl flex items-center justify-center shrink-0 text-white"
                        style={{
                          background: 'linear-gradient(135deg, var(--primary), var(--primary-dark))',
                        }}
                      >
                        <Megaphone size={18} />
                      </span>
                      <div className="min-w-0">
                        <h2
                          className="text-base sm:text-lg font-bold tracking-tight truncate"
                          style={{ color: 'var(--text)' }}
                        >
                          Create Official Announcement
                        </h2>
                        <p className="text-xs truncate" style={{ color: 'var(--text-light)' }}>
                          Publishing as {session?.name} ({session?.role}) · Live Rich Text Editor
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        if (!submitting) setComposerOpen(false);
                      }}
                      aria-label="Close modal"
                      className="w-9 h-9 rounded-full inline-flex items-center justify-center cursor-pointer transition-transform hover:scale-105"
                      style={{
                        background: 'var(--surface-soft)',
                        border: '1px solid var(--glass-border)',
                        color: 'var(--text)',
                      }}
                    >
                      <X size={17} />
                    </button>
                  </div>

                  {/* Scrollable WYSIWYG Rich Text Body */}
                  <div className="flex-1 min-h-0 flex flex-col overflow-y-auto p-5 sm:p-6 gap-4">
                    <div className="flex flex-col sm:flex-row sm:items-center gap-3 shrink-0">
                      <input
                        type="text"
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                        placeholder="Announcement headline (optional)..."
                        className="input input-bordered flex-1 rounded-2xl text-sm font-semibold"
                      />
                      <div
                        className="inline-flex p-1 rounded-2xl shrink-0 self-start"
                        style={{
                          background: 'var(--surface-soft)',
                          border: '1px solid var(--glass-border)',
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => setEditorMode('write')}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold cursor-pointer border-none transition-all"
                          style={{
                            background: editorMode === 'write' ? 'var(--primary)' : 'transparent',
                            color: editorMode === 'write' ? '#ffffff' : 'var(--text-light)',
                          }}
                        >
                          <Edit3 size={13} /> Write
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditorMode('preview')}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold cursor-pointer border-none transition-all"
                          style={{
                            background: editorMode === 'preview' ? 'var(--primary)' : 'transparent',
                            color: editorMode === 'preview' ? '#ffffff' : 'var(--text-light)',
                          }}
                        >
                          <Eye size={13} /> Preview
                        </button>
                      </div>
                    </div>

                    {editorMode === 'write' ? (
                      <>
                        {/* Functional WYSIWYG Toolbar with Active State Highlighting + Colors */}
                        <div
                          className="flex flex-wrap items-center gap-1 p-2 rounded-2xl shrink-0 relative"
                          style={{
                            background: 'var(--surface-soft)',
                            border: '1px solid var(--glass-border)',
                          }}
                        >
                          {toolbarButtons.map((tool) => {
                            const Icon = tool.icon;
                            return (
                              <button
                                key={tool.id}
                                type="button"
                                onMouseDown={(e) => {
                                  e.preventDefault();
                                  tool.action();
                                }}
                                title={tool.label}
                                aria-pressed={tool.active}
                                className="inline-flex items-center justify-center w-8 h-8 rounded-xl cursor-pointer transition-all border-none"
                                style={{
                                  background: tool.active ? 'var(--primary)' : 'transparent',
                                  color: tool.active ? '#ffffff' : 'var(--text)',
                                  boxShadow: tool.active
                                    ? '0 2px 10px color-mix(in srgb, var(--primary) 35%, transparent)'
                                    : 'none',
                                }}
                              >
                                <Icon size={15} />
                              </button>
                            );
                          })}

                          <div className="h-5 w-px mx-1" style={{ background: 'var(--divider)' }} />

                          {/* Font Color Picker */}
                          <div className="relative" onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                setOpenPicker((p) => (p === 'color' ? null : 'color'));
                              }}
                              onClick={(e) => e.stopPropagation()}
                              title="Font Color"
                              className="inline-flex flex-col items-center justify-center w-8 h-8 rounded-xl cursor-pointer transition-all border-none"
                              style={{
                                background:
                                  openPicker === 'color' || activeFormats.textColor
                                    ? 'color-mix(in srgb, var(--primary) 16%, transparent)'
                                    : 'transparent',
                                color: 'var(--text)',
                              }}
                            >
                              <Palette size={14} />
                              <span
                                style={{
                                  width: 14,
                                  height: 3,
                                  borderRadius: 99,
                                  marginTop: 1,
                                  background: activeFormats.textColor || 'var(--primary)',
                                }}
                              />
                            </button>

                            {openPicker === 'color' && (
                              <div
                                onMouseDown={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                }}
                                onClick={(e) => e.stopPropagation()}
                                className="absolute left-0 top-10 p-2.5 rounded-2xl flex items-center gap-1.5"
                                style={{
                                  zIndex: 60,
                                  background: 'var(--modal-bg)',
                                  border: '1px solid var(--glass-border)',
                                  boxShadow: 'var(--shadow-lg)',
                                  backdropFilter: 'blur(20px)',
                                }}
                              >
                                {TEXT_COLORS.map((c) => (
                                  <button
                                    key={c.label}
                                    type="button"
                                    title={c.label}
                                    onMouseDown={(e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      applyTextColor(c.value);
                                    }}
                                    onClick={(e) => e.stopPropagation()}
                                    className="w-6 h-6 rounded-full cursor-pointer transition-transform hover:scale-115 shrink-0"
                                    style={{
                                      background: c.swatch,
                                      border: '2px solid var(--surface-solid)',
                                      boxShadow: '0 0 0 1px var(--divider)',
                                    }}
                                  />
                                ))}
                              </div>
                            )}
                          </div>

                          {/* Highlight Color Picker */}
                          <div className="relative" onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                setOpenPicker((p) => (p === 'highlight' ? null : 'highlight'));
                              }}
                              onClick={(e) => e.stopPropagation()}
                              title="Highlight Text"
                              className="inline-flex flex-col items-center justify-center w-8 h-8 rounded-xl cursor-pointer transition-all border-none"
                              style={{
                                background:
                                  openPicker === 'highlight' || activeFormats.highlightColor
                                    ? 'color-mix(in srgb, var(--primary) 16%, transparent)'
                                    : 'transparent',
                                color: 'var(--text)',
                              }}
                            >
                              <Highlighter size={14} />
                              <span
                                style={{
                                  width: 14,
                                  height: 3,
                                  borderRadius: 99,
                                  marginTop: 1,
                                  background: activeFormats.highlightColor || '#facc15',
                                }}
                              />
                            </button>

                            {openPicker === 'highlight' && (
                              <div
                                onMouseDown={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                }}
                                onClick={(e) => e.stopPropagation()}
                                className="absolute left-0 top-10 p-2.5 rounded-2xl flex items-center gap-1.5"
                                style={{
                                  zIndex: 60,
                                  background: 'var(--modal-bg)',
                                  border: '1px solid var(--glass-border)',
                                  boxShadow: 'var(--shadow-lg)',
                                  backdropFilter: 'blur(20px)',
                                }}
                              >
                                {HIGHLIGHT_COLORS.map((c) => (
                                  <button
                                    key={c.label}
                                    type="button"
                                    title={c.label}
                                    onMouseDown={(e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      applyHighlightColor(c.value);
                                    }}
                                    onClick={(e) => e.stopPropagation()}
                                    className="w-6 h-6 rounded-full cursor-pointer transition-transform hover:scale-115 flex items-center justify-center text-[10px] font-bold shrink-0"
                                    style={{
                                      background: c.value === 'transparent' ? 'var(--surface-soft)' : c.swatch,
                                      color: 'var(--text-light)',
                                      border: '2px solid var(--surface-solid)',
                                      boxShadow: '0 0 0 1px var(--divider)',
                                    }}
                                  >
                                    {c.value === 'transparent' ? '×' : ''}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>

                          <div className="h-5 w-px mx-1" style={{ background: 'var(--divider)' }} />

                          {QUICK_EMOJIS.map((em) => (
                            <button
                              key={em}
                              type="button"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                insertEmoji(em);
                              }}
                              className="w-7 h-7 rounded-lg text-sm inline-flex items-center justify-center cursor-pointer border-none bg-transparent hover:scale-115 transition-transform"
                              title={`Insert ${em}`}
                            >
                              {em}
                            </button>
                          ))}
                        </div>

                        {/* Live WYSIWYG contentEditable surface (supports direct image paste) */}
                        <div className="relative flex-1 flex flex-col min-h-0">
                          {plainLength === 0 && !hasEmbeddedMedia && (
                            <div
                              className="pointer-events-none absolute top-4 left-4 right-4 text-sm"
                              style={{ color: 'var(--text-lighter)' }}
                            >
                              Type your announcement here — highlight text to apply Headings, Bold, Colors, Highlights, Lists, or paste an image (Ctrl+V)...
                            </div>
                          )}
                          <div
                            ref={editorRef}
                            contentEditable
                            suppressContentEditableWarning
                            onInput={() => {
                              syncFromEditor();
                              refreshActiveFormats();
                            }}
                            onKeyUp={refreshActiveFormats}
                            onMouseUp={refreshActiveFormats}
                            onFocus={refreshActiveFormats}
                            onPaste={(e) => void handleEditorPaste(e)}
                            className="rich-announcement w-full flex-1 rounded-2xl p-4 sm:p-5 outline-none text-sm leading-relaxed overflow-y-auto"
                            style={{
                              minHeight: '300px',
                              background: 'var(--surface-soft)',
                              border: '1.5px solid var(--glass-border)',
                              color: 'var(--text)',
                              whiteSpace: 'pre-wrap',
                              wordBreak: 'break-word',
                            }}
                          />
                        </div>
                      </>
                    ) : (
                      <div
                        className="flex-1 rounded-2xl p-5 sm:p-6 overflow-y-auto"
                        style={{
                          minHeight: '300px',
                          background: 'var(--surface-soft)',
                          border: '1px solid var(--glass-border)',
                        }}
                      >
                        <div className="flex items-center gap-2 mb-3">
                          <span
                            className="badge badge-sm rounded-full"
                            style={{
                              background: 'var(--tag-announcement-bg)',
                              color: 'var(--tag-announcement-text)',
                              border: '1px solid var(--tag-announcement-border)',
                            }}
                          >
                            📢 Announcement
                          </span>
                          <span className="text-xs" style={{ color: 'var(--text-light)' }}>
                            Live Card Preview
                          </span>
                        </div>
                        {composedHtml ? (
                          <RichTextContent content={composedHtml} />
                        ) : !image ? (
                          <span className="text-sm" style={{ color: 'var(--text-lighter)' }}>
                            Nothing written yet...
                          </span>
                        ) : null}
                        {image && (
                          <img
                            src={image}
                            alt="Announcement attachment preview"
                            className="w-full object-contain rounded-xl mt-3"
                            style={{ maxHeight: '320px' }}
                          />
                        )}
                      </div>
                    )}

                    {editorMode === 'write' && image && (
                      <div
                        className="relative rounded-2xl overflow-hidden p-1.5 shrink-0"
                        style={{
                          background: 'var(--surface-soft)',
                          border: '1px solid var(--glass-border)',
                        }}
                      >
                        <img
                          src={image}
                          alt="Announcement attachment"
                          className="w-full object-contain rounded-xl"
                          style={{ maxHeight: '220px' }}
                        />
                        <button
                          type="button"
                          onClick={() => setImage(null)}
                          aria-label="Remove image"
                          className="absolute top-3 right-3 w-8 h-8 rounded-full inline-flex items-center justify-center bg-black/60 text-white cursor-pointer border-none"
                        >
                          <X size={15} />
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Modal Footer */}
                  <div
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-t shrink-0"
                    style={{ borderColor: 'var(--divider)' }}
                  >
                    <div className="flex items-center gap-2">
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/*"
                        onChange={handleImageUpload}
                        className="hidden"
                      />
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="btn btn-outline btn-sm rounded-full gap-1.5"
                      >
                        <ImageIcon size={14} />
                        {image ? 'Change Photo' : 'Add Photo'}
                      </button>
                      <span className="text-xs tabular-nums" style={{ color: 'var(--text-lighter)' }}>
                        {plainLength + title.trim().length} chars
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setComposerOpen(false)}
                        disabled={submitting}
                        className="btn btn-ghost btn-sm rounded-full px-4"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => void handlePublish()}
                        disabled={submitting || !hasContent}
                        className="btn btn-primary btn-sm rounded-full px-5 gap-1.5"
                      >
                        {submitting ? (
                          <>
                            <Loader2 size={14} className="animate-spin" /> Publishing...
                          </>
                        ) : (
                          <>
                            <Send size={14} /> Publish
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body
        )
      : null;

  const list = posts ?? [];

  return (
    <div>
      {/* Header Row with Role-Gated Create Announcement Button */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
        <div>
          <h1
            className="text-2xl sm:text-3xl font-bold tracking-tight flex items-center gap-2.5"
            style={{ color: 'var(--text)' }}
          >
            <span
              className="w-9 h-9 rounded-2xl inline-flex items-center justify-center shrink-0"
              style={{
                background: 'var(--tag-announcement-bg)',
                color: 'var(--primary)',
                border: '1px solid var(--glass-border)',
              }}
            >
              <Megaphone size={18} />
            </span>
            Announcements
          </h1>
          <p className="text-sm mt-1" style={{ color: 'var(--text-light)' }}>
            Official university notices and updates
          </p>
        </div>

        {canCreate && (
          <button
            type="button"
            onClick={() => setComposerOpen(true)}
            className="btn btn-primary rounded-full px-5 gap-2 self-start sm:self-auto"
            style={{ minHeight: '42px' }}
          >
            <Plus size={16} />
            <span>Create Announcement</span>
          </button>
        )}
      </div>

      {/* Announcements List */}
      <div style={{ maxWidth: '860px', margin: '0 auto' }}>
        {loading && (
          <div className="text-center py-12">
            <span className="loading loading-spinner loading-md" style={{ color: 'var(--primary)' }} />
            <p className="mt-2 text-sm" style={{ color: 'var(--text-lighter)' }}>
              Loading announcements...
            </p>
          </div>
        )}
        {hasError && !loading && (
          <div className="liquid-glass-card rounded-2xl p-6 text-center">
            <p className="text-sm mb-4" style={{ color: 'var(--text-light)' }}>
              Could not load announcements — check your connection and try again.
            </p>
            <button onClick={refresh} className="btn btn-primary btn-sm rounded-full px-5">
              Retry
            </button>
          </div>
        )}
        {!loading && !hasError && list.length === 0 && (
          <div className="liquid-glass-card rounded-2xl p-8 text-center">
            <Megaphone
              size={28}
              className="mx-auto mb-2"
              style={{ color: 'var(--text-lighter)', opacity: 0.6 }}
            />
            <div className="text-sm" style={{ color: 'var(--text-light)' }}>
              No announcements yet.
            </div>
          </div>
        )}
        <div className="flex flex-col gap-4">
          {list.map((post) => (
            <div
              key={post.id}
              className="liquid-glass-card overflow-hidden"
              style={{ borderRadius: 'var(--radius-lg)' }}
            >
              <FeedPost post={post} />
            </div>
          ))}
        </div>
      </div>

      {modalNode}
    </div>
  );
}
