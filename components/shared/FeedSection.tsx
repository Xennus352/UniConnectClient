'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Newspaper } from 'lucide-react';
import FeedComposer from './FeedComposer';
import FeedPost from './FeedPost';
import { useFeedPosts } from '@/lib/hooks';
import { useSession } from './session';
import type { Post } from '@/lib/hooks';

export default function FeedSection() {
  const router = useRouter();
  const { user: session } = useSession();
  const { posts, loading, loadingMore, hasMore, loadMore, hasError, refresh } = useFeedPosts();
  const sentinelRef = useRef<HTMLDivElement>(null);

  const [composerOpen, setComposerOpen] = useState(false);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [blinkId, setBlinkId] = useState<string | null>(null);
  const [injected, setInjected] = useState<Post[]>([]);
  const [hashtag, setHashtag] = useState<string | null>(null);
  const scrolledRef = useRef(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const id = params.get('post') ?? null;
    if (id) {
      const t = setTimeout(() => setFocusId(id), 0);
      return () => clearTimeout(t);
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const tag = params.get('hashtag') ?? null;
    setHashtag(tag ? tag.replace(/^#/, '') : null);
  }, []);

  useEffect(() => {
    const handler = (e: Event) => {
      const id = (e as CustomEvent).detail as string;
      if (!id) return;
      scrolledRef.current = false;
      setBlinkId(null);
      setFocusId(id);
    };
    window.addEventListener('uniconnect-focus-post', handler);
    return () => window.removeEventListener('uniconnect-focus-post', handler);
  }, []);

  const clearHashtag = () => {
    setHashtag(null);
    router.replace(window.location.pathname, { scroll: false });
  };

  useEffect(() => {
    const id = focusId;
    if (!id || scrolledRef.current) return;
    if (!(posts ?? []).some((p) => p.id === id) && !injected.some((p) => p.id === id)) return;
    scrolledRef.current = true;
    const el = document.getElementById(`post-${id}`);
    if (el) {
      document.body.style.overflow = '';
      const t = setTimeout(() => {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setBlinkId(id);
      }, 80);
      return () => clearTimeout(t);
    }
  }, [posts, injected, focusId]);

  useEffect(() => {
    const id = focusId;
    if (!id || !posts) return;
    if (posts.some((p) => p.id === id) || injected.some((p) => p.id === id)) return;
    const fetchPost = async () => {
      const res = await fetch(`/api/posts/${id}`, { cache: 'no-store' });
      const data = (res.ok ? await res.json() : null) as Post | null;
      if (data && data.status !== 'approved') return;
      if (data) setInjected((prev) => (prev.some((p) => p.id === data.id) ? prev : [...prev, data]));
    };
    void fetchPost();
  }, [posts, injected, focusId]);

  const displayPosts = useMemo(() => {
    const isAnnouncement = (p: Post) =>
      Array.isArray(p.tags) &&
      (p.tags as { label?: string }[]).some(
        (t) => (t.label ?? '').replace(/^#/, '').trim().toLowerCase() === 'announcement'
      );

    let base =
      injected.length === 0
        ? posts ?? []
        : [...injected, ...(posts ?? [])].sort((a, b) => b.created_at - a.created_at);
    if (hashtag) {
      base = base.filter(
        (p) =>
          Array.isArray(p.tags) &&
          (p.tags as { label?: string }[]).some(
            (t) => (t.label ?? '').replace(/^#/, '').toLowerCase() === hashtag.toLowerCase()
          )
      );
    } else {
      // Announcements belong exclusively in the Announcements section, not the general Feed.
      base = base.filter((p) => p.id === focusId || !isAnnouncement(p));
    }
    return base;
  }, [posts, injected, hashtag, focusId]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadMore();
      },
      { rootMargin: '400px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMore, loadMore]);

  return (
    <div>
      {/* Header Row matching Announcements */}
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
              <Newspaper size={18} />
            </span>
            Campus Feed
          </h1>
          <p className="text-sm mt-1" style={{ color: 'var(--text-light)' }}>
            Share campus updates, questions, and Lost &amp; Found
          </p>
        </div>
      </div>

      <div style={{ maxWidth: '860px', margin: '0 auto' }}>
        <FeedComposer
          avatarInitials={session?.initials}
          open={composerOpen}
          onOpenChange={setComposerOpen}
          onPosted={refresh}
        />

        {hashtag && (
          <div
            className="liquid-glass-card flex items-center justify-between gap-2 mb-4 px-4 py-2.5"
            style={{ borderRadius: 'var(--radius-md)' }}
          >
            <div className="flex items-center gap-2 text-sm font-semibold" style={{ color: 'var(--primary)' }}>
              <span>#{hashtag}</span>
              <span className="text-xs font-medium" style={{ color: 'var(--text-light)' }}>
                — {displayPosts.length} {displayPosts.length === 1 ? 'post' : 'posts'}
              </span>
            </div>
            <button
              onClick={clearHashtag}
              className="cursor-pointer border-none text-xs font-semibold px-2 py-1 rounded-lg"
              style={{ color: 'var(--text-light)', background: 'none' }}
              onMouseEnter={(e) => {
                e.currentTarget.style.color = 'var(--primary)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.color = 'var(--text-light)';
              }}
            >
              Clear ✕
            </button>
          </div>
        )}

        {loading && (
          <div className="text-center py-12">
            <span className="loading loading-spinner loading-md" style={{ color: 'var(--primary)' }} />
            <p className="mt-2 text-sm" style={{ color: 'var(--text-lighter)' }}>
              Loading feed...
            </p>
          </div>
        )}

        {hasError && !loading && (
          <div className="liquid-glass-card rounded-2xl p-6 text-center">
            <p className="text-sm mb-4" style={{ color: 'var(--text-light)' }}>
              Could not load the feed — check your connection and try again.
            </p>
            <button onClick={refresh} className="btn btn-primary btn-sm rounded-full px-5">
              Retry
            </button>
          </div>
        )}

        {displayPosts.length === 0 && !loading && !hasError && (
          <div className="liquid-glass-card rounded-2xl p-8 text-center">
            <Newspaper
              size={28}
              className="mx-auto mb-2"
              style={{ color: 'var(--text-lighter)', opacity: 0.6 }}
            />
            <p className="text-sm" style={{ color: 'var(--text-light)' }}>
              {hashtag
                ? `No posts with #${hashtag} yet.`
                : 'No posts yet — be the first to share something with the university.'}
            </p>
          </div>
        )}

        <div className="flex flex-col gap-4">
          {displayPosts.map((post) => (
            <div
              key={post.id}
              id={`post-${post.id}`}
              className={`liquid-glass-card overflow-hidden ${blinkId === post.id ? 'notif-blink' : ''}`}
              style={{ borderRadius: 'var(--radius-lg)' }}
            >
              <FeedPost post={post} />
            </div>
          ))}
        </div>

        {hasMore && (
          <div ref={sentinelRef} className="text-center py-6 text-xs" style={{ color: 'var(--text-lighter)' }}>
            {loadingMore ? 'Loading more...' : 'Scroll for more'}
          </div>
        )}
      </div>
    </div>
  );
}
