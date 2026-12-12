'use client';

import { useState, useEffect, useCallback } from 'react';
import { ShieldCheck, Check, X } from 'lucide-react';
import { useRealtime } from '@/lib/realtime/client';
import { toast } from 'sonner';
import PostTag from './PostTag';

function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString();
}

type PostRow = {
  id: string;
  author_name: string;
  author_initials: string;
  author_role: string;
  content: string;
  image?: string | null;
  video_url?: string | null;
  tags: { label: string; color: string; emoji?: string }[];
  created_at: number;
  ai_flags?: string | null;
  moderation_note?: string | null;
};

export default function ModerationSection() {
  const [pending, setPending] = useState<PostRow[] | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/posts?status=pending&limit=50', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const rows = (await res.json()) as (Omit<PostRow, 'tags'> & { tags?: PostRow['tags'] | null })[];
      setPending(rows.map((row) => ({ ...row, tags: row.tags ?? [] })));
    } catch {
      setPending([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Re-fetch the queue whenever a post is created, moderated or removed.
  useRealtime<PostRow>('post:new', (row) => {
    if (row?.id) void load();
  });
  useRealtime<PostRow>('post:updated', (row) => {
    if (row?.id) void load();
  });
  useRealtime<{ id: string }>('post:deleted', ({ id }) => {
    if (id) void load();
  });

  const handleApprove = async (postId: string, authorName: string) => {
    const res = await fetch(`/api/posts/${postId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved' }),
    });
    if (res.ok) toast.success(`Post by ${authorName} approved and published to the feed`);
    else {
      const err = await res.json().catch(() => ({ message: 'Failed to approve post' }));
      toast.error(err.message || 'Failed to approve post');
    }
  };

  const handleReject = async (postId: string, authorName: string) => {
    const res = await fetch(`/api/posts/${postId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'rejected', moderationNote: note.trim() }),
    });
    if (res.ok) {
      toast.error(`Post by ${authorName} rejected`);
      setRejectingId(null);
      setNote('');
    } else {
      const err = await res.json().catch(() => ({ message: 'Failed to reject post' }));
      toast.error(err.message || 'Failed to reject post');
    }
  };

  return (
    <div className="max-w-[860px] mx-auto">
      <div className="flex items-center gap-2.5 mb-5">
        <ShieldCheck size={20} style={{ color: 'var(--primary)' }} />
        <h2 className="text-xl font-bold" style={{ color: 'var(--accent)' }}>Moderation Queue</h2>
      </div>

      {!pending && (
        <div className="text-center py-12 text-sm" style={{ color: 'var(--text-lighter)' }}>Loading...</div>
      )}

      {pending && pending.length === 0 && (
        <div
          className="bg-base-100 backdrop-blur-xl text-center py-16"
          style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)' }}
        >
          <ShieldCheck size={36} className="mx-auto mb-3 opacity-40" style={{ color: 'var(--success)' }} />
          <p className="text-sm" style={{ color: 'var(--text-light)' }}>No posts awaiting review</p>
          <p className="text-xs mt-1" style={{ color: 'var(--text-lighter)' }}>
            Lost &amp; Found posts that pass the AI content filter land here for approval
          </p>
        </div>
      )}

      {pending?.map((post) => (
        <div key={post.id} className="mb-4 bg-base-100 backdrop-blur-xl" style={{ borderRadius: 'var(--radius-lg)', border: '1px solid var(--surface-border)', boxShadow: 'var(--shadow-sm)', overflow: 'hidden' }}>
          <div className="flex items-center gap-3 px-5 pt-4">
            <div className="w-9 h-9 rounded-full bg-gradient-to-br from-primary to-secondary flex items-center justify-center text-white font-bold shrink-0" style={{ fontSize: 12 }}>
              {post.author_initials}
            </div>
            <div className="flex-1">
              <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--accent)' }}>{post.author_name}</div>
              <div style={{ fontSize: 11.5, color: 'var(--text-lighter)' }}>
                {post.author_role} {'\u2022'} {timeAgo(post.created_at)}
              </div>
            </div>
            {post.ai_flags && (
              <span className="badge badge-sm gap-1" style={{ background: 'rgba(251,191,36,0.14)', color: '#b45309' }}>
                AI: {post.ai_flags}
              </span>
            )}
          </div>
          <div className="px-5 py-3" style={{ fontSize: 14, color: 'var(--text)', lineHeight: 1.6 }}>
            {post.content}
          </div>
          {post.image && (
            <div className="px-5 pb-2">
              <img src={post.image} alt="" className="rounded-xl w-full object-cover" style={{ maxHeight: 260, border: '1px solid var(--surface-border)' }} />
            </div>
          )}
          {post.video_url && (
            <div className="px-5 pb-2">
              <video src={post.video_url} controls playsInline className="rounded-xl w-full object-cover" style={{ maxHeight: 260, border: '1px solid var(--surface-border)' }} />
            </div>
          )}
          {post.tags.length > 0 && (
            <div className="flex gap-[6px] px-5 pb-3 flex-wrap">
              {post.tags.map((tag, i) => (
                <PostTag key={i} label={tag.label} emoji={tag.emoji} />
              ))}
            </div>
          )}
          <div className="px-5 pb-4 pt-2" style={{ borderTop: '1px solid var(--surface)' }}>
            {rejectingId === post.id ? (
              <div className="flex items-center gap-2 flex-wrap pt-2">
                <input
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Reason for rejection (optional)..."
                  className="flex-1 min-w-[200px] px-3 py-2 outline-none"
                  style={{ fontSize: 13, color: 'var(--text)', background: 'var(--divider)', borderRadius: 'var(--radius-md)', border: '1.5px solid var(--surface-border)' }}
                />
                <button
                  onClick={() => handleReject(post.id, post.author_name)}
                  className="btn btn-error btn-sm"
                  disabled={!note.trim()}
                >
                  Confirm Reject
                </button>
                <button onClick={() => { setRejectingId(null); setNote(''); }} className="btn btn-ghost btn-sm">
                  Cancel
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-2 pt-2">
                <button
                  onClick={() => handleApprove(post.id, post.author_name)}
                  className="flex items-center gap-1.5 px-4 py-2 text-xs font-semibold cursor-pointer border-none"
                  style={{ borderRadius: 'var(--radius-sm)', background: 'linear-gradient(var(--success), #059669)', color: '#fff' }}
                >
                  <Check size={14} /> Approve & Publish
                </button>
                <button
                  onClick={() => { setRejectingId(post.id); setNote(''); }}
                  className="flex items-center gap-1.5 px-4 py-2 text-xs font-semibold cursor-pointer border-none"
                  style={{ borderRadius: 'var(--radius-sm)', background: 'linear-gradient(var(--danger), #b91c1c)', color: '#fff' }}
                >
                  <X size={14} /> Reject
                </button>
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
