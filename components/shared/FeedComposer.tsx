'use client';

import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Image as ImageIcon,
  Video,
  Send,
  X,
  Loader2,
  PenLine,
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
  RemoveFormatting,
  Palette,
  Highlighter,
  Plus,
} from 'lucide-react';
import { toast } from 'sonner';
import { useSession } from './session';
import RichTextContent, { sanitizeRichHtml } from './RichTextContent';

const TAG_OPTIONS = [
  { label: 'General', color: 'badge-ghost', emoji: '💬' },
  { label: 'Lost & Found', color: 'badge-warning', emoji: '🔍' },
];

const QUICK_EMOJIS = ['💬', '🔍', '🎓', '💡', '🎉', '📍', '🙏', '🔥'];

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

const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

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

function ScanOverlay({ label }: { label: string }) {
  const corners = [
    { top: 0, left: 0, bTop: true, bLeft: true, bBottom: false, bRight: false },
    { top: 0, right: 0, bTop: true, bRight: true, bBottom: false, bLeft: false },
    { bottom: 0, left: 0, bBottom: true, bLeft: true, bTop: false, bRight: false },
    { bottom: 0, right: 0, bBottom: true, bRight: true, bTop: false, bLeft: false },
  ];
  const bracket: React.CSSProperties = {
    position: 'absolute',
    width: 12,
    height: 12,
    borderColor: 'rgba(34, 255, 136, 0.85)',
    borderStyle: 'solid',
    borderWidth: 0,
  };
  return (
    <div className="absolute inset-0 z-10 overflow-hidden pointer-events-none rounded-2xl">
      <div className="scan-grid absolute inset-0 opacity-40" />
      <div
        className="scan-sweep-line"
        style={{ background: 'linear-gradient(to bottom, transparent, rgba(34, 255, 136, 0.5), transparent)' }}
      />
      <div
        className="absolute top-2 left-2 flex items-center gap-1.5 px-2 py-1 rounded-sm"
        style={{
          background: 'rgba(0, 20, 10, 0.8)',
          border: '1px solid rgba(34, 255, 136, 0.45)',
          color: '#22ff88',
          fontSize: 10,
          fontWeight: 700,
          letterSpacing: 1,
          zIndex: 2,
        }}
      >
        <span
          className="inline-block w-1.5 h-1.5 rounded-full"
          style={{ background: '#22ff88', animation: 'scan-blink 0.9s ease-in-out infinite' }}
        />
        SCANNING {label}
      </div>
      {corners.map((c, i) => (
        <span
          key={i}
          style={{
            ...bracket,
            top: c.top,
            left: c.left,
            right: c.right,
            bottom: c.bottom,
            borderTopWidth: c.bTop ? 1.5 : 0,
            borderLeftWidth: c.bLeft ? 1.5 : 0,
            borderBottomWidth: c.bBottom ? 1.5 : 0,
            borderRightWidth: c.bRight ? 1.5 : 0,
          }}
        />
      ))}
    </div>
  );
}

// Extract a single JPEG frame (~30% into the video, max 640px wide) so the
// AI video models can analyse the visual content. The frame is sent only to
// the moderation endpoint and is never stored.
function extractVideoFrame(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const video = document.createElement('video');
      video.preload = 'metadata';
      video.muted = true;
      video.playsInline = true;
      const url = URL.createObjectURL(file);
      video.src = url;
      video.onloadedmetadata = () => {
        if (!video.duration || !isFinite(video.duration)) return;
        video.currentTime = Math.min(Math.max(video.duration * 0.3, 0), Math.max(video.duration - 0.2, 0));
      };
      video.onseeked = () => {
        try {
          const maxW = 640;
          const scale = Math.min(1, maxW / Math.max(video.videoWidth, 1));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
          canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
          canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
          URL.revokeObjectURL(url);
          resolve(canvas.toDataURL('image/jpeg', 0.7));
        } catch {
          URL.revokeObjectURL(url);
          resolve(null);
        }
      };
      video.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(null);
      };
    } catch {
      resolve(null);
    }
  });
}

interface FeedComposerProps {
  avatarInitials?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onPosted?: () => void;
  showInlineTrigger?: boolean;
}

export default function FeedComposer({
  avatarInitials,
  open: controlledOpen,
  onOpenChange,
  onPosted,
  showInlineTrigger = true,
}: FeedComposerProps) {
  const { user: session } = useSession();

  const [internalOpen, setInternalOpen] = useState(false);
  const isOpen = controlledOpen !== undefined ? controlledOpen : internalOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setInternalOpen(next);
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange]
  );

  const [editorMode, setEditorMode] = useState<'write' | 'preview'>('write');
  const [htmlBody, setHtmlBody] = useState('');
  const [plainLength, setPlainLength] = useState(0);
  const [image, setImage] = useState<string | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [activeFormats, setActiveFormats] = useState<ActiveFormats>(EMPTY_FORMATS);
  const [openPicker, setOpenPicker] = useState<'color' | 'highlight' | null>(null);

  const editorRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);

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
      // Ignore queryCommandState exceptions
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

  useEffect(() => {
    if (isOpen && editorMode === 'write' && editorRef.current) {
      if (editorRef.current.innerHTML !== htmlBody) {
        editorRef.current.innerHTML = htmlBody;
      }
    }
  }, [isOpen, editorMode]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!isOpen || editorMode !== 'write') return;
    const onSelectionChange = () => refreshActiveFormats();
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, [isOpen, editorMode, refreshActiveFormats]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        if (openPicker) {
          setOpenPicker(null);
        } else {
          setOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, submitting, openPicker, setOpen]);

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
    const isCurrentlyActive = blockTag === 'h2' ? activeFormats.h2 : activeFormats.quote;
    document.execCommand('formatBlock', false, isCurrentlyActive ? 'p' : blockTag);
    syncFromEditor();
    refreshActiveFormats();
  };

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

  const handleImageUpload = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      if (videoFile) {
        toast.error('Remove the video before adding a photo');
        return;
      }
      if (file.size > 4 * 1024 * 1024) {
        toast.error('Please choose an image under 4 MB.');
        return;
      }
      void compressImageToDataUrl(file)
        .then((dataUrl) => setImage(dataUrl))
        .catch(() => toast.error('Could not load image.'));
    },
    [videoFile]
  );

  const handleVideoUpload = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      if (!file.type.startsWith('video/')) {
        toast.error('Please choose a video file');
        return;
      }
      if (file.size > MAX_VIDEO_BYTES) {
        toast.error('Video must be 100MB or smaller');
        return;
      }
      if (image) {
        toast.error('Remove the photo before adding a video');
        return;
      }
      setVideoFile(file);
      setVideoUrl(URL.createObjectURL(file));
    },
    [image]
  );

  const removeImage = useCallback(() => {
    setImage(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, []);

  const removeVideo = useCallback(() => {
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    setVideoUrl(null);
    setVideoFile(null);
    if (videoInputRef.current) videoInputRef.current.value = '';
  }, [videoUrl]);

  const toggleTag = useCallback((tag: string) => {
    setSelectedTag((prev) => (prev === tag ? null : tag));
  }, []);

  const sanitizedHtml = useMemo(() => sanitizeRichHtml(htmlBody).trim(), [htmlBody]);
  const hasEmbeddedMedia = htmlBody.includes('<img') || htmlBody.includes('<hr') || htmlBody.includes('<li');
  const hasContent = plainLength > 0 || hasEmbeddedMedia || Boolean(image) || Boolean(videoFile);

  const handlePost = useCallback(async () => {
    if (!hasContent || submitting) return;
    if (!session) {
      toast.error('Please sign in to post');
      return;
    }
    setSubmitting(true);
    let uploadedKey: string | null = null;
    try {
      let mediaVideoUrl: string | null = null;
      let videoFrame: string | null = null;
      if (videoFile) {
        const formData = new FormData();
        formData.append('file', videoFile);
        formData.append('folder', 'post-media');
        const uploadRes = await fetch('/api/uploads', { method: 'POST', body: formData });
        const uploaded = (await uploadRes.json().catch(() => ({}))) as {
          url?: string;
          key?: string;
          message?: string;
        };
        if (!uploadRes.ok || !uploaded.url) throw new Error(uploaded.message || 'Could not upload video');
        uploadedKey = uploaded.key ?? null;
        mediaVideoUrl = uploaded.url;
        videoFrame = await extractVideoFrame(videoFile);
      }
      const res = await fetch('/api/posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: sanitizedHtml,
          image: image || undefined,
          videoUrl: mediaVideoUrl,
          videoFrame,
          tags: selectedTag ? TAG_OPTIONS.filter((t) => t.label === selectedTag) : [],
          item_status: selectedTag === 'Lost & Found' ? 'lost' : undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.message || 'Failed to submit post');
      }
      setHtmlBody('');
      setPlainLength(0);
      setImage(null);
      removeVideo();
      setSelectedTag(null);
      setActiveFormats(EMPTY_FORMATS);
      setOpenPicker(null);
      setEditorMode('write');
      setOpen(false);
      onPosted?.();
      if (data.status === 'approved') {
        toast.success('Your post passed the AI content filter and is now live in the feed');
      } else {
        toast.info('Your post passed the AI filter and was submitted for review by the moderation team');
      }
    } catch (e) {
      if (uploadedKey) {
        await fetch(`/api/uploads?key=${encodeURIComponent(uploadedKey)}`, { method: 'DELETE' }).catch(() => null);
      }
      toast.error(e instanceof Error ? e.message : 'Failed to submit post. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }, [hasContent, submitting, session, videoFile, sanitizedHtml, image, selectedTag, removeVideo, setOpen, onPosted]);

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

  const selectedTagObj = TAG_OPTIONS.find((t) => t.label === selectedTag) ?? null;

  const modalNode =
    typeof document !== 'undefined'
      ? createPortal(
          <AnimatePresence>
            {isOpen && (
              <motion.div
                key="feed-composer-backdrop"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.18 }}
                onClick={() => {
                  if (!submitting) {
                    setOpenPicker(null);
                    setOpen(false);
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
                aria-label="Create campus post"
              >
                <motion.div
                  key="feed-composer-box"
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
                        <PenLine size={18} />
                      </span>
                      <div className="min-w-0">
                        <h2
                          className="text-base sm:text-lg font-bold tracking-tight truncate"
                          style={{ color: 'var(--text)' }}
                        >
                          Create Campus Post
                        </h2>
                        <p className="text-xs truncate" style={{ color: 'var(--text-light)' }}>
                          Posting as {session?.name || 'Member'} ({session?.role || 'campus'}) · Live Rich Text Editor
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        if (!submitting) setOpen(false);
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
                    {/* Tag Selector + Write/Preview Toggle */}
                    <div className="flex flex-wrap items-center justify-between gap-3 shrink-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-semibold" style={{ color: 'var(--text-light)' }}>
                          Tag:
                        </span>
                        {TAG_OPTIONS.map((tag) => {
                          const active = selectedTag === tag.label;
                          return (
                            <button
                              key={tag.label}
                              type="button"
                              onClick={() => toggleTag(tag.label)}
                              className="px-3 py-1.5 text-xs font-semibold rounded-full cursor-pointer transition-all"
                              style={{
                                background: active ? 'var(--primary)' : 'var(--surface-soft)',
                                color: active ? '#ffffff' : 'var(--text-light)',
                                border: active ? '1px solid var(--primary)' : '1px solid var(--glass-border)',
                              }}
                            >
                              {tag.emoji} {tag.label}
                            </button>
                          );
                        })}
                      </div>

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
                        {/* Functional WYSIWYG Toolbar */}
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

                        {/* Live WYSIWYG contentEditable surface */}
                        <div className="relative flex-1 flex flex-col min-h-0">
                          {plainLength === 0 && !hasEmbeddedMedia && (
                            <div
                              className="pointer-events-none absolute top-4 left-4 right-4 text-sm"
                              style={{ color: 'var(--text-lighter)' }}
                            >
                              Share your thoughts with the university — highlight text to apply Headings, Bold, Colors, Lists, or paste an image (Ctrl+V)...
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
                              minHeight: '280px',
                              background: 'var(--surface-soft)',
                              border: '1.5px solid var(--glass-border)',
                              color: 'var(--text)',
                              whiteSpace: 'pre-wrap',
                              wordBreak: 'break-word',
                            }}
                          />
                          {submitting && <ScanOverlay label="TEXT" />}
                        </div>
                      </>
                    ) : (
                      <div
                        className="flex-1 rounded-2xl p-5 sm:p-6 overflow-y-auto"
                        style={{
                          minHeight: '280px',
                          background: 'var(--surface-soft)',
                          border: '1px solid var(--glass-border)',
                        }}
                      >
                        <div className="flex items-center gap-2 mb-3">
                          {selectedTagObj && (
                            <span
                              className="badge badge-sm rounded-full"
                              style={{
                                background: 'var(--surface-solid)',
                                color: 'var(--primary)',
                                border: '1px solid var(--glass-border)',
                              }}
                            >
                              {selectedTagObj.emoji} {selectedTagObj.label}
                            </span>
                          )}
                          <span className="text-xs" style={{ color: 'var(--text-light)' }}>
                            Live Feed Card Preview
                          </span>
                        </div>
                        {sanitizedHtml ? (
                          <RichTextContent content={sanitizedHtml} />
                        ) : !image && !videoUrl ? (
                          <span className="text-sm" style={{ color: 'var(--text-lighter)' }}>
                            Nothing written yet...
                          </span>
                        ) : null}
                        {image && (
                          <img
                            src={image}
                            alt="Post photo preview"
                            className="w-full object-contain rounded-xl mt-3"
                            style={{ maxHeight: '320px' }}
                          />
                        )}
                        {videoUrl && (
                          <video
                            src={videoUrl}
                            controls
                            muted
                            playsInline
                            className="w-full object-contain rounded-xl mt-3"
                            style={{ maxHeight: '320px' }}
                          />
                        )}
                      </div>
                    )}

                    {/* Attached Photo / Video previews in Write mode */}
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
                          alt="Upload preview"
                          className="w-full object-contain rounded-xl"
                          style={{ maxHeight: '220px' }}
                        />
                        <button
                          type="button"
                          onClick={removeImage}
                          aria-label="Remove image"
                          className="absolute top-3 right-3 z-20 w-8 h-8 rounded-full inline-flex items-center justify-center bg-black/60 text-white cursor-pointer border-none"
                        >
                          <X size={15} />
                        </button>
                        {submitting && <ScanOverlay label="PHOTO" />}
                      </div>
                    )}

                    {editorMode === 'write' && videoUrl && (
                      <div
                        className="relative rounded-2xl overflow-hidden p-1.5 shrink-0"
                        style={{
                          background: 'var(--surface-soft)',
                          border: '1px solid var(--glass-border)',
                        }}
                      >
                        <video
                          src={videoUrl}
                          controls
                          muted
                          playsInline
                          className="w-full object-contain rounded-xl"
                          style={{ maxHeight: '220px' }}
                        />
                        <button
                          type="button"
                          onClick={removeVideo}
                          aria-label="Remove video"
                          className="absolute top-3 right-3 z-20 w-8 h-8 rounded-full inline-flex items-center justify-center bg-black/60 text-white cursor-pointer border-none"
                        >
                          <X size={15} />
                        </button>
                        {submitting && <ScanOverlay label="VIDEO" />}
                      </div>
                    )}
                  </div>

                  {/* Modal Footer */}
                  <div
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-t shrink-0"
                    style={{ borderColor: 'var(--divider)' }}
                  >
                    <div className="flex items-center gap-2 flex-wrap">
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/*"
                        onChange={handleImageUpload}
                        className="hidden"
                      />
                      <input
                        ref={videoInputRef}
                        type="file"
                        accept="video/*"
                        onChange={handleVideoUpload}
                        className="hidden"
                      />
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={Boolean(videoFile) || submitting}
                        className="btn btn-outline btn-sm rounded-full gap-1.5"
                      >
                        <ImageIcon size={14} />
                        {image ? 'Change Photo' : 'Add Photo'}
                      </button>
                      <button
                        type="button"
                        onClick={() => videoInputRef.current?.click()}
                        disabled={Boolean(image) || submitting}
                        className="btn btn-outline btn-sm rounded-full gap-1.5"
                      >
                        <Video size={14} />
                        {videoFile ? 'Change Video' : 'Add Video'}
                      </button>
                      <span className="text-xs tabular-nums" style={{ color: 'var(--text-lighter)' }}>
                        {plainLength} chars
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setOpen(false)}
                        disabled={submitting}
                        className="btn btn-ghost btn-sm rounded-full px-4"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => void handlePost()}
                        disabled={submitting || !hasContent}
                        className="btn btn-primary btn-sm rounded-full px-5 gap-1.5"
                      >
                        {submitting ? (
                          <>
                            <Loader2 size={14} className="animate-spin" /> Scanning & Posting...
                          </>
                        ) : (
                          <>
                            <Send size={14} /> Post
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

  return (
    <>
      {showInlineTrigger && (
        <div
          className="liquid-glass-card p-4 mb-5 transition-all"
          style={{ borderRadius: 'var(--radius-lg)' }}
        >
          <div className="flex items-center gap-3">
            <div
              className="w-10 h-10 rounded-full flex items-center justify-center shrink-0 font-bold text-white"
              style={{
                background: 'linear-gradient(135deg, var(--primary), var(--primary-dark))',
                fontSize: 13.5,
              }}
            >
              {avatarInitials || session?.initials || 'U'}
            </div>
            <button
              type="button"
              onClick={() => setOpen(true)}
              className="flex-1 text-left px-4 py-2.5 rounded-full cursor-pointer transition-all text-sm"
              style={{
                background: 'var(--surface-soft)',
                border: '1px solid var(--glass-border)',
                color: 'var(--text-light)',
              }}
            >
              Share your thoughts, questions, or Lost &amp; Found with campus...
            </button>
          </div>

          <div
            className="flex items-center justify-between gap-2 mt-3 pt-3 border-t flex-wrap"
            style={{ borderColor: 'var(--divider)' }}
          >
            <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => {
                  setOpen(true);
                  setTimeout(() => fileInputRef.current?.click(), 180);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold cursor-pointer transition-all border-none"
                style={{ background: 'var(--surface-soft)', color: 'var(--text-light)' }}
              >
                <ImageIcon size={14} style={{ color: 'var(--primary)' }} /> Photo
              </button>
              <button
                type="button"
                onClick={() => {
                  setOpen(true);
                  setTimeout(() => videoInputRef.current?.click(), 180);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold cursor-pointer transition-all border-none"
                style={{ background: 'var(--surface-soft)', color: 'var(--text-light)' }}
              >
                <Video size={14} style={{ color: '#059669' }} /> Video
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedTag('Lost & Found');
                  setOpen(true);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold cursor-pointer transition-all border-none"
                style={{ background: 'var(--surface-soft)', color: 'var(--text-light)' }}
              >
                🔍 Lost &amp; Found
              </button>
            </div>
            <button
              type="button"
              onClick={() => setOpen(true)}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full text-xs font-semibold cursor-pointer border-none text-white"
              style={{ background: 'linear-gradient(135deg, var(--primary), var(--primary-dark))' }}
            >
              <Plus size={14} /> Create Post
            </button>
          </div>
        </div>
      )}

      {modalNode}
    </>
  );
}
