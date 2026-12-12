'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'framer-motion';
import {
  X,
  Bold,
  Italic,
  Underline,
  Heading2,
  List,
  ListOrdered,
  Minus,
  Quote,
  Eye,
  Edit3,
  Check,
  Loader2,
  RemoveFormatting,
  Palette,
  Highlighter,
  Pencil,
} from 'lucide-react';
import { toast } from 'sonner';
import RichTextContent, { sanitizeRichHtml } from './RichTextContent';

const QUICK_EMOJIS = ['📢', '🎓', '📅', '⚠️', '✅', '📍', '💡', '🎉'];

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

function toInitialEditorHtml(raw: string): string {
  const hasHtml = /<(b|strong|i|em|u|s|strike|mark|font|h1|h2|h3|p|div|br|ul|ol|li|blockquote|hr|span|img)\b[^>]*>/i.test(raw);
  if (hasHtml) return sanitizeRichHtml(raw);
  // Plain text with newlines -> safe HTML preserving line breaks
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br>');
}

interface RichTextEditModalProps {
  open: boolean;
  title?: string;
  subtitle?: string;
  initialContent: string;
  onClose: () => void;
  onSave: (sanitizedHtml: string) => Promise<void>;
}

export default function RichTextEditModal({
  open,
  title = 'Edit Post',
  subtitle = 'Live Rich Text Editor — edit formatted text directly',
  initialContent,
  onClose,
  onSave,
}: RichTextEditModalProps) {
  const [editorMode, setEditorMode] = useState<'write' | 'preview'>('write');
  const [htmlBody, setHtmlBody] = useState('');
  const [plainLength, setPlainLength] = useState(0);
  const [saving, setSaving] = useState(false);
  const [activeFormats, setActiveFormats] = useState<ActiveFormats>(EMPTY_FORMATS);
  const [openPicker, setOpenPicker] = useState<'color' | 'highlight' | null>(null);

  const editorRef = useRef<HTMLDivElement>(null);

  // Initialize editor HTML whenever the modal opens
  useEffect(() => {
    if (!open) return;
    const initialHtml = toInitialEditorHtml(initialContent);
    setHtmlBody(initialHtml);
    setEditorMode('write');
    setOpenPicker(null);
    setActiveFormats(EMPTY_FORMATS);
    const t = setTimeout(() => {
      if (editorRef.current) {
        editorRef.current.innerHTML = initialHtml;
        setPlainLength((editorRef.current.textContent ?? '').length);
      }
    }, 30);
    return () => clearTimeout(t);
  }, [open, initialContent]);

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
      // Ignore
    }

    setActiveFormats({ h2, bold, italic, underline, ul, ol, quote, textColor, highlightColor });
  }, []);

  useEffect(() => {
    if (open && editorMode === 'write' && editorRef.current) {
      if (editorRef.current.innerHTML !== htmlBody) {
        editorRef.current.innerHTML = htmlBody;
      }
    }
  }, [open, editorMode]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open || editorMode !== 'write') return;
    const onSelectionChange = () => refreshActiveFormats();
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, [open, editorMode, refreshActiveFormats]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) {
        if (openPicker) setOpenPicker(null);
        else onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, saving, openPicker, onClose]);

  const execCmd = (command: string, value?: string) => {
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    document.execCommand('styleWithCSS', false, 'true');
    document.execCommand(command, false, value);
    syncFromEditor();
    refreshActiveFormats();
  };

  const toggleBlock = (blockTag: 'h2' | 'blockquote') => {
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    const isActive = blockTag === 'h2' ? activeFormats.h2 : activeFormats.quote;
    document.execCommand('formatBlock', false, isActive ? 'p' : blockTag);
    syncFromEditor();
    refreshActiveFormats();
  };

  const insertDivider = () => {
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    const ok = document.execCommand('insertHTML', false, '<hr /><p><br></p>');
    if (!ok) el.insertAdjacentHTML('beforeend', '<hr /><p><br></p>');
    syncFromEditor();
    refreshActiveFormats();
  };

  const clearFormatting = () => {
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
      document.execCommand('removeFormat', false);
      document.execCommand('formatBlock', false, 'p');
      try {
        document.execCommand('hiliteColor', false, 'transparent');
      } catch {
        // Ignore
      }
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
    if (!ok) document.execCommand('backColor', false, color);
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
      if (!ok) el.insertAdjacentHTML('beforeend', imgHtml);
      syncFromEditor();
    } catch {
      toast.error('Could not paste image.');
    }
  };

  const sanitizedHtml = useMemo(() => sanitizeRichHtml(htmlBody).trim(), [htmlBody]);
  const hasContent = plainLength > 0 || htmlBody.includes('<img') || htmlBody.includes('<hr') || htmlBody.includes('<li');

  const handleSave = async () => {
    if (!hasContent || saving) return;
    setSaving(true);
    try {
      await onSave(sanitizedHtml);
    } finally {
      setSaving(false);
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

  if (typeof document === 'undefined') return null;

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          key="rich-edit-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={() => {
            if (!saving) {
              setOpenPicker(null);
              onClose();
            }
          }}
          className="fixed inset-0 flex items-center justify-center"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            padding: 'clamp(8px, 2vw, 24px)',
            background: 'rgba(15, 23, 42, 0.56)',
            backdropFilter: 'blur(12px)',
            WebkitBackdropFilter: 'blur(12px)',
          }}
          role="dialog"
          aria-modal="true"
          aria-label={title}
        >
          <motion.div
            key="rich-edit-box"
            initial={{ opacity: 0, scale: 0.95, y: 18 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 10 }}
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
            {/* Header */}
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
                  <Pencil size={17} />
                </span>
                <div className="min-w-0">
                  <h2 className="text-base sm:text-lg font-bold tracking-tight truncate" style={{ color: 'var(--text)' }}>
                    {title}
                  </h2>
                  <p className="text-xs truncate" style={{ color: 'var(--text-light)' }}>
                    {subtitle}
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => {
                  if (!saving) onClose();
                }}
                aria-label="Close editor"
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

            {/* Body */}
            <div className="flex-1 min-h-0 flex flex-col overflow-y-auto p-5 sm:p-6 gap-4">
              <div className="flex items-center justify-between gap-3 shrink-0">
                <span className="text-xs font-medium" style={{ color: 'var(--text-light)' }}>
                  Edit your formatted content directly — no HTML tags shown
                </span>
                <div
                  className="inline-flex p-1 rounded-2xl shrink-0"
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

                    {/* Highlight Picker */}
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

                  <div className="relative flex-1 flex flex-col min-h-0">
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
                      className="rich-announcement w-full flex-1 rounded-2xl p-4 sm:p-5 outline-none text-base leading-relaxed overflow-y-auto"
                      style={{
                        minHeight: '320px',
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
                    minHeight: '320px',
                    background: 'var(--surface-soft)',
                    border: '1px solid var(--glass-border)',
                  }}
                >
                  <div className="text-xs mb-3" style={{ color: 'var(--text-light)' }}>
                    Live Preview
                  </div>
                  {sanitizedHtml ? (
                    <RichTextContent content={sanitizedHtml} />
                  ) : (
                    <span className="text-sm" style={{ color: 'var(--text-lighter)' }}>
                      Nothing written yet...
                    </span>
                  )}
                </div>
              )}
            </div>

            {/* Footer */}
            <div
              className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-t shrink-0"
              style={{ borderColor: 'var(--divider)' }}
            >
              <span className="text-xs tabular-nums" style={{ color: 'var(--text-lighter)' }}>
                {plainLength} chars
              </span>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={saving}
                  className="btn btn-ghost btn-sm rounded-full px-4"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handleSave()}
                  disabled={saving || !hasContent}
                  className="btn btn-primary btn-sm rounded-full px-5 gap-1.5"
                >
                  {saving ? (
                    <>
                      <Loader2 size={14} className="animate-spin" /> Saving...
                    </>
                  ) : (
                    <>
                      <Check size={14} /> Save Changes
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
  );
}
