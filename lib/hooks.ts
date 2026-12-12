'use client';

// Client data hooks: REST (`/api/*`) for state, Socket.IO for live updates.
//
// These replace the old Supabase hooks one-for-one — same hook names, same
// return shapes — so components changed only their imports and carry no
// database client around. Every list hook re-fetches authoritative state when
// the socket reconnects, because events that fired while offline are gone.

import { useCallback, useEffect, useRef, useState } from 'react';
import { getSocket, useRealtime } from './realtime/client';
import { getCurrentStaff } from '@/components/shared/api';
import type { StaffRecord } from '@/components/shared/api';
import type {
  Post,
  PostComment,
  Conversation,
  ChatMessage,
  Notification,
  Activity,
  ActivityComment,
  EventRow,
  EventRegistration,
  ParticipantMeta,
} from './types';

export type {
  Post,
  PostComment as Comment,
  Conversation,
  ChatMessage,
  Notification,
  Activity,
  ActivityComment,
  EventRow,
  EventRegistration,
  ParticipantMeta,
};

export interface ConvMeta {
  id: string;
  status: string;
  requestedBy: string;
  blockedBy: string;
  lastMessageAt: number;
  preview: string;
  unread: number;
  other: { email: string; name: string; initials: string };
}

export interface ChatMeta {
  id: string;
  status: string;
  requestedBy: string;
  blockedBy: string;
  other: { email: string; name: string; initials: string };
}

const FEED_PAGE_SIZE = 10;
const ACTIVITIES_PAGE_SIZE = 20;
const COMMENTS_PAGE_SIZE = 20;
const PENDING_STATUSES = ['pending', 'pending_review'];

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function isNetworkFetchError(error: unknown): boolean {
  return error instanceof TypeError && /failed to fetch|networkerror|load failed/i.test(error.message);
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal, cache: 'no-store' });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(body.message || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

async function getJsonWithRetry<T>(url: string, signal: AbortSignal, retries = 3, delayMs = 400): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      return await getJson<T>(url, signal);
    } catch (error) {
      lastError = error;
      if (signal.aborted || isAbortError(error)) throw error;
      if (attempt < retries) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delayMs * attempt);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        if (signal.aborted) throw error;
      }
    }
  }
  throw lastError;
}

/** Re-run `load` whenever the socket (re)connects, so missed events self-heal. */
function useSocketRefresh(load: () => void): void {
  const ref = useRef(load);
  useEffect(() => {
    ref.current = load;
  }, [load]);
  useEffect(() => {
    const socket = getSocket();
    const onConnect = () => ref.current();
    socket.on('connect', onConnect);
    return () => {
      socket.off('connect', onConnect);
    };
  }, []);
}

// ---------------------------------------------------------------------------
// Feed posts
// ---------------------------------------------------------------------------

export function usePendingPosts() {
  const [pending, setPending] = useState<Post[] | null>(null);

  const refresh = useCallback(async () => {
    try {
      const rows = await getJson<Post[]>(`/api/posts?status=pending&limit=50`);
      setPending(rows);
    } catch (error) {
      console.error('Pending posts fetch error:', error);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useSocketRefresh(refresh);

  const isPending = (row: Partial<Post>) => typeof row.status === 'string' && PENDING_STATUSES.includes(row.status);

  useRealtime<Post>('post:new', (row) => {
    if (!row?.id || !isPending(row)) return;
    setPending((prev) => (prev?.some((p) => p.id === row.id) ? prev : [row, ...(prev ?? [])]));
  });
  useRealtime<Post>('post:updated', (row) => {
    if (!row?.id) return;
    setPending((prev) => {
      if (!prev) return prev;
      if (isPending(row)) {
        return prev.some((p) => p.id === row.id) ? prev.map((p) => (p.id === row.id ? { ...p, ...row } : p)) : [row, ...prev];
      }
      return prev.filter((p) => p.id !== row.id);
    });
  });
  useRealtime<{ id: string }>('post:deleted', ({ id }) => {
    setPending((prev) => prev?.filter((p) => p.id !== id) ?? prev);
  });

  const removePending = useCallback((id: string) => {
    setPending((prev) => prev?.filter((p) => p.id !== id) ?? prev);
  }, []);

  return { pending, loading: pending === null, removePending, refresh };
}

export function useFeedPosts(enabled = true) {
  const [posts, setPosts] = useState<Post[] | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [hasError, setHasError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) return undefined;
    const controller = new AbortController();
    const load = async () => {
      try {
        const rows = await getJsonWithRetry<Post[]>(`/api/posts?status=approved&limit=${FEED_PAGE_SIZE}`, controller.signal);
        setHasError(false);
        setPosts(rows);
        setHasMore(rows.length === FEED_PAGE_SIZE);
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) return;
        if (!isNetworkFetchError(error)) {
          console.warn('Feed fetch error:', error instanceof Error ? error.message : String(error));
        }
        setHasError(true);
        setPosts((prev) => prev ?? []);
        setHasMore(false);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [attempt, enabled]);

  const refresh = useCallback(() => {
    if (!enabled) return;
    setHasError(false);
    setLoading(true);
    setAttempt((a) => a + 1);
  }, [enabled]);
  useSocketRefresh(refresh);

  useRealtime<Post>('post:new', (row) => {
    if (!row?.id || row.status !== 'approved') return;
    setPosts((prev) => {
      if (!prev || prev.some((p) => p.id === row.id)) return prev;
      return [row, ...prev];
    });
  });
  useRealtime<Post>('post:updated', (row) => {
    if (!row?.id) return;
    setPosts((prev) =>
      prev
        ?.map((p) => (p.id === row.id ? { ...p, ...row } : p))
        .filter((p) => p.status === 'approved') ?? prev
    );
  });
  useRealtime<{ id: string }>('post:deleted', ({ id }) => {
    setPosts((prev) => prev?.filter((p) => p.id !== id) ?? prev);
  });

  const loadMore = useCallback(async () => {
    if (loadingMore || !hasMore || !posts || posts.length === 0) return;
    setLoadingMore(true);
    try {
      const last = posts[posts.length - 1];
      const rows = await getJsonWithRetry<Post[]>(
        `/api/posts?status=approved&limit=${FEED_PAGE_SIZE}&before=${last.created_at}`,
        new AbortController().signal,
        2,
        600
      );
      setPosts((prev) => {
        const existing = new Set((prev ?? []).map((p) => p.id));
        return [...(prev ?? []), ...rows.filter((p) => !existing.has(p.id))];
      });
      setHasMore(rows.length === FEED_PAGE_SIZE);
    } catch (error) {
      console.error('Feed load-more error:', error);
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, hasMore, posts]);

  return { posts, loading: enabled && (loading || posts === null), loadingMore, hasMore, loadMore, hasError, refresh };
}

const normalizeTag = (s: string) => s.replace(/^#/, '').replace(/[^a-z0-9]/gi, '').toLowerCase();

function postHasTag(p: { tags?: unknown; content?: string | null }, aliases: string[]): boolean {
  const tags = (p.tags ?? []) as { label?: string }[];
  if (tags.some((t) => aliases.includes(normalizeTag(t.label ?? '')))) return true;
  if (p.content) {
    for (const m of p.content.matchAll(/#[\w&]+/gi)) {
      if (aliases.includes(normalizeTag(m[0]))) return true;
    }
  }
  return false;
}

function useTaggedPosts(aliases: string[]) {
  const [posts, setPosts] = useState<Post[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const rows = await getJsonWithRetry<Post[]>(`/api/posts?status=approved&limit=50`, controller.signal);
        setHasError(false);
        setPosts(rows.filter((p) => postHasTag(p, aliases)));
      } catch (error) {
        if (controller.signal.aborted) return;
        console.error('Tagged posts fetch error:', error);
        setHasError(true);
        setPosts([]);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void load();
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- aliases identity is stable per hook
  }, [attempt]);

  const refresh = useCallback(() => {
    setHasError(false);
    setLoading(true);
    setAttempt((a) => a + 1);
  }, []);
  useSocketRefresh(refresh);

  const qualifies = (row: Post) => row.status === 'approved' && postHasTag(row, aliases);
  useRealtime<Post>('post:new', (row) => {
    if (!row?.id || !qualifies(row)) return;
    setPosts((prev) => (prev?.some((p) => p.id === row.id) ? prev : [row, ...(prev ?? [])]));
  });
  useRealtime<Post>('post:updated', (row) => {
    if (!row?.id) return;
    setPosts((prev) => prev?.map((p) => (p.id === row.id ? { ...p, ...row } : p)).filter((p) => qualifies(p)) ?? prev);
  });
  useRealtime<{ id: string }>('post:deleted', ({ id }) => {
    setPosts((prev) => prev?.filter((p) => p.id !== id) ?? prev);
  });

  return { posts, loading, hasError, refresh };
}

export function useLostFoundPosts() {
  return useTaggedPosts(['lostfound', 'lostandfound']);
}

export function useAnnouncementPosts() {
  return useTaggedPosts(['announcement', 'announcements']);
}

export function usePostShares(postId: string) {
  const [shares, setShares] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    getJson<Post>(`/api/posts/${postId}?fields=shares_count`)
      .then((row) => {
        if (!cancelled) setShares(row.shares_count ?? 0);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [postId]);
  useRealtime<{ post_id: string; shares_count: number }>('post:shared', (payload) => {
    if (payload?.post_id === postId) setShares(payload.shares_count);
  });
  useRealtime<Post>('post:updated', (row) => {
    if (row?.id === postId && typeof row.shares_count === 'number') setShares(row.shares_count);
  });
  return { shares, loading: shares === null };
}

export function usePostLikes(postId: string, meEmail: string) {
  const [liked, setLiked] = useState(false);
  const [likes, setLikes] = useState<number | null>(null);
  const me = (meEmail ?? '').toLowerCase();

  useEffect(() => {
    let cancelled = false;
    getJson<{ likes: number; liked: boolean }>(`/api/posts/${postId}/like`)
      .then((data) => {
        if (cancelled) return;
        setLikes(data.likes);
        setLiked(data.liked);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [postId, me]);

  useRealtime<{ post_id: string; liked: boolean; likes_count: number; user_email?: string }>('post:liked', (payload) => {
    if (payload?.post_id !== postId) return;
    setLikes(payload.likes_count);
    if ((payload.user_email ?? '').toLowerCase() === me) setLiked(payload.liked);
  });

  return { liked, likes, loading: likes === null };
}

export function useComments(postId: string) {
  const [comments, setComments] = useState<PostComment[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getJson<PostComment[]>(`/api/posts/${postId}/comments?offset=0&limit=${COMMENTS_PAGE_SIZE}`)
      .then((rows) => {
        if (cancelled) return;
        setComments(rows);
        setHasMore(rows.length === COMMENTS_PAGE_SIZE);
      })
      .catch(() => {
        if (!cancelled) setComments([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [postId]);

  useRealtime<{ comment: PostComment }>('comment:new', ({ comment }) => {
    if (comment?.post_id !== postId) return;
    setComments((prev) => {
      if (!prev || prev.some((c) => c.id === comment.id)) return prev;
      return [...prev, comment].sort((a, b) => a.created_at - b.created_at);
    });
  });
  useRealtime<{ comment: PostComment }>('comment:updated', ({ comment }) => {
    if (comment?.post_id !== postId) return;
    setComments((prev) => prev?.map((c) => (c.id === comment.id ? comment : c)) ?? prev);
  });
  useRealtime<{ id: string; post_id: string }>('comment:deleted', ({ id, post_id }) => {
    if (post_id !== postId) return;
    setComments((prev) => prev?.filter((c) => c.id !== id) ?? prev);
  });

  const loadMore = useCallback(async () => {
    if (loadingMore || !hasMore || !comments) return;
    setLoadingMore(true);
    try {
      const rows = await getJson<PostComment[]>(
        `/api/posts/${postId}/comments?offset=${comments.length}&limit=${COMMENTS_PAGE_SIZE}`
      );
      setComments((prev) => {
        const existing = new Set((prev ?? []).map((c) => c.id));
        return [...(prev ?? []), ...rows.filter((c) => !existing.has(c.id))].sort((a, b) => a.created_at - b.created_at);
      });
      setHasMore(rows.length === COMMENTS_PAGE_SIZE);
    } catch (error) {
      console.error('Comments load-more error:', error);
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, hasMore, comments, postId]);

  return { comments, loading, loadingMore, hasMore, loadMore };
}

// ---------------------------------------------------------------------------
// Conversations & messages
// ---------------------------------------------------------------------------

function enrichConvs(rows: Conversation[], me: string): ConvMeta[] {
  return rows
    .map((conv) => {
      const meta: ParticipantMeta[] = Array.isArray(conv.participant_meta) ? conv.participant_meta : [];
      const otherEmail = (conv.participant_ids ?? []).find((p) => p !== me) || '';
      const other = meta.find((m) => m.email === otherEmail) ?? {
        email: otherEmail,
        name: otherEmail.split('@')[0],
        initials: otherEmail.slice(0, 2).toUpperCase(),
      };
      const unreadMap = (conv.unread_map ?? {}) as Record<string, number>;
      return {
        id: conv.id,
        status: conv.status || 'active',
        requestedBy: conv.requested_by || '',
        blockedBy: conv.blocked_by || '',
        lastMessageAt: conv.last_message_at,
        preview: conv.preview ?? 'No messages yet',
        unread: unreadMap[me] ?? 0,
        other,
      };
    })
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt);
}

export function useConversations(me: string) {
  const [items, setItems] = useState<ConvMeta[] | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(() => {
    if (!me) return;
    getJson<Conversation[]>('/api/conversations')
      .then((rows) => setItems(enrichConvs(rows, me)))
      .catch(() => setItems((prev) => prev ?? []))
      .finally(() => setLoading(false));
  }, [me]);

  useEffect(() => {
    refresh();
  }, [refresh]);
  useSocketRefresh(refresh);

  const isMine = (row: Partial<Conversation>) => Array.isArray(row.participant_ids) && row.participant_ids.includes(me);

  useRealtime<Conversation>('conversation:new', (row) => {
    if (!row?.id || !isMine(row)) return;
    setItems((prev) => (prev?.some((c) => c.id === row.id) ? prev : [enrichConvs([row], me)[0], ...(prev ?? [])]));
  });
  const upsert = (row: Conversation) => {
    if (!row?.id || !isMine(row)) return;
    setItems((prev) => {
      if (!prev) return prev;
      const next = prev.some((c) => c.id === row.id)
        ? prev.map((c) => (c.id === row.id ? enrichConvs([row], me)[0] : c))
        : [enrichConvs([row], me)[0], ...prev];
      return next.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
    });
  };
  useRealtime<Conversation>('conversation:updated', upsert);
  useRealtime<{ message: ChatMessage; conversation?: Conversation }>('message:new', (payload) => {
    if (payload?.conversation) upsert(payload.conversation);
  });
  useRealtime<{ id: string }>('conversation:deleted', ({ id }) => {
    setItems((prev) => prev?.filter((c) => c.id !== id) ?? prev);
  });

  return { conversations: items, loading };
}

export async function fetchConvPreviews(me: string): Promise<Record<string, string>> {
  const rows = await getJson<Conversation[]>('/api/conversations');
  const map: Record<string, string> = {};
  for (const conv of rows) {
    if (!conv.participant_ids.includes(me)) continue;
    map[conv.id] = conv.preview ?? 'No messages yet';
  }
  return map;
}

export function useMessages(conversationId: string) {
  const [messages, setMessages] = useState<ChatMessage[] | null>(null);
  useEffect(() => {
    if (!conversationId) return;
    let cancelled = false;
    setMessages(null);
    getJson<ChatMessage[]>(`/api/conversations/${conversationId}/messages?limit=50`)
      .then((rows) => {
        if (!cancelled) setMessages(rows);
      })
      .catch(() => {
        if (!cancelled) setMessages([]);
      });
    return () => {
      cancelled = true;
    };
  }, [conversationId]);

  useRealtime<{ message: ChatMessage }>('message:new', ({ message }) => {
    if (message?.conversation_id !== conversationId) return;
    setMessages((prev) => {
      if (!prev) return prev;
      const existing = prev.find((m) => m.id === message.id);
      if (existing) return prev.map((m) => (m.id === message.id ? { ...m, ...message } : m));
      return [...prev, message];
    });
  });
  useRealtime<{ message: ChatMessage }>('message:updated', ({ message }) => {
    if (message?.conversation_id !== conversationId) return;
    setMessages((prev) => prev?.map((m) => (m.id === message.id ? { ...m, ...message } : m)) ?? prev);
  });
  useRealtime<{ id: string; conversation_id: string }>('message:deleted', ({ id, conversation_id }) => {
    if (conversation_id !== conversationId) return;
    setMessages((prev) => prev?.filter((m) => m.id !== id) ?? prev);
  });

  return { messages, loading: messages === null };
}

function mapConv(row: Conversation, me: string): ChatMeta {
  const meta: ParticipantMeta[] = Array.isArray(row.participant_meta) ? row.participant_meta : [];
  const otherEmail = (row.participant_ids ?? []).find((p) => p !== me) || '';
  const other = meta.find((m) => m.email === otherEmail) ?? {
    email: otherEmail,
    name: otherEmail.split('@')[0],
    initials: otherEmail.slice(0, 2).toUpperCase(),
  };
  return {
    id: row.id,
    status: row.status || 'active',
    requestedBy: row.requested_by || '',
    blockedBy: row.blocked_by || '',
    other,
  };
}

export function useConversationDetail(conversationId: string) {
  const [conv, setConv] = useState<ChatMeta | null>(null);
  useEffect(() => {
    if (!conversationId) return;
    let cancelled = false;
    getJson<Conversation>(`/api/conversations/${conversationId}`)
      .then((row) => {
        if (!cancelled) setConv(mapConv(row, ''));
      })
      .catch(() => {
        if (!cancelled) setConv(null);
      });
    return () => {
      cancelled = true;
    };
  }, [conversationId]);
  useRealtime<Conversation>('conversation:updated', (row) => {
    if (row?.id === conversationId) setConv(mapConv(row, ''));
  });
  return { conv };
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

export function useNotifications(recipientEmail: string, role: string) {
  const [items, setItems] = useState<Notification[] | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(() => {
    if (!recipientEmail) return;
    getJson<Notification[]>('/api/notifications')
      .then((rows) => setItems(rows))
      .catch(() => setItems((prev) => prev ?? []))
      .finally(() => setLoading(false));
  }, [recipientEmail, role]);

  useEffect(() => {
    refresh();
  }, [refresh]);
  useSocketRefresh(refresh);

  const isMine = (row: Partial<Notification>) =>
    row?.recipient_email === recipientEmail || (!row?.recipient_email && row?.recipient_role === role);

  useRealtime<Notification>('notification:new', (row) => {
    if (!row?.id || !isMine(row)) return;
    setItems((prev) => (prev?.some((n) => n.id === row.id) ? prev : [row, ...(prev ?? [])]));
  });
  useRealtime<Notification>('notification:read', (row) => {
    if (!row?.id) return;
    setItems((prev) => prev?.map((n) => (n.id === row.id ? { ...n, ...row } : n)) ?? prev);
  });
  useRealtime('notification:all-read', () => {
    setItems((prev) => prev?.map((n) => ({ ...n, read: true })) ?? prev);
  });

  return { notifications: items, loading };
}

// ---------------------------------------------------------------------------
// Activities
// ---------------------------------------------------------------------------

export function useActivities() {
  const [items, setItems] = useState<Activity[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [hasError, setHasError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const rows = await getJsonWithRetry<Activity[]>(`/api/activities?limit=${ACTIVITIES_PAGE_SIZE}`, controller.signal);
        setHasError(false);
        setItems(rows);
        setHasMore(rows.length === ACTIVITIES_PAGE_SIZE);
      } catch (error) {
        if (controller.signal.aborted) return;
        console.error('Activities fetch error:', error);
        setHasError(true);
        setItems((prev) => prev ?? []);
        setHasMore(false);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [attempt]);

  const refresh = useCallback(() => {
    setHasError(false);
    setLoading(true);
    setAttempt((a) => a + 1);
  }, []);
  useSocketRefresh(refresh);

  useRealtime<Activity>('activity:new', (row) => {
    if (!row?.id) return;
    setItems((prev) => (prev?.some((a) => a.id === row.id) ? prev : [row, ...(prev ?? [])]));
  });
  useRealtime<Activity>('activity:updated', (row) => {
    if (!row?.id) return;
    setItems((prev) => prev?.map((a) => (a.id === row.id ? { ...a, ...row } : a)) ?? prev);
  });
  useRealtime<{ id: string }>('activity:deleted', ({ id }) => {
    setItems((prev) => prev?.filter((a) => a.id !== id) ?? prev);
  });

  const loadMore = useCallback(async () => {
    if (loadingMore || !hasMore || !items || items.length === 0) return;
    setLoadingMore(true);
    try {
      const last = items[items.length - 1];
      const rows = await getJsonWithRetry<Activity[]>(
        `/api/activities?limit=${ACTIVITIES_PAGE_SIZE}&before=${last.created_at}`,
        new AbortController().signal,
        2,
        600
      );
      setItems((prev) => {
        const existing = new Set((prev ?? []).map((a) => a.id));
        return [...(prev ?? []), ...rows.filter((a) => !existing.has(a.id))];
      });
      setHasMore(rows.length === ACTIVITIES_PAGE_SIZE);
    } catch (error) {
      console.error('Activities load-more error:', error);
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, hasMore, items]);

  return { activities: items, loading, loadingMore, hasMore, loadMore, hasError, refresh };
}

export function useActivityShares(activityId: string) {
  const [shares, setShares] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    getJson<Activity>(`/api/activities/${activityId}`)
      .then((row) => {
        if (!cancelled) setShares(row.shares_count ?? 0);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [activityId]);
  useRealtime<{ activity_id: string; shares_count: number }>('activity:shared', (payload) => {
    if (payload?.activity_id === activityId) setShares(payload.shares_count);
  });
  useRealtime<Activity>('activity:updated', (row) => {
    if (row?.id === activityId && typeof row.shares_count === 'number') setShares(row.shares_count);
  });
  return { shares, loading: shares === null };
}

export function useActivityLikes(activityId: string, meEmail: string) {
  const [liked, setLiked] = useState(false);
  const [likes, setLikes] = useState<number | null>(null);
  const me = (meEmail ?? '').toLowerCase();

  useEffect(() => {
    let cancelled = false;
    getJson<{ likes: number; liked: boolean }>(`/api/activities/${activityId}/like`)
      .then((data) => {
        if (cancelled) return;
        setLikes(data.likes);
        setLiked(data.liked);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [activityId, me]);

  useRealtime<{ activity_id: string; liked: boolean; likes_count: number; user_email?: string }>('activity:liked', (payload) => {
    if (payload?.activity_id !== activityId) return;
    setLikes(payload.likes_count);
    if ((payload.user_email ?? '').toLowerCase() === me) setLiked(payload.liked);
  });

  return { liked, likes, loading: likes === null };
}

export function useActivityComments(activityId: string) {
  const [comments, setComments] = useState<ActivityComment[] | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    getJson<ActivityComment[]>(`/api/activities/${activityId}/comments`)
      .then((rows) => {
        if (!cancelled) setComments(rows);
      })
      .catch(() => {
        if (!cancelled) setComments([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activityId]);

  useRealtime<{ comment: ActivityComment }>('comment:new', ({ comment }) => {
    if (comment?.activity_id !== activityId) return;
    setComments((prev) => {
      if (!prev || prev.some((c) => c.id === comment.id)) return prev;
      return [...prev, comment].sort((a, b) => a.created_at - b.created_at);
    });
  });
  useRealtime<{ comment: ActivityComment }>('comment:updated', ({ comment }) => {
    if (comment?.activity_id !== activityId) return;
    setComments((prev) => prev?.map((c) => (c.id === comment.id ? comment : c)) ?? prev);
  });
  useRealtime<{ id: string; activity_id?: string }>('comment:deleted', ({ id, activity_id }) => {
    if (activity_id !== activityId) return;
    setComments((prev) => prev?.filter((c) => c.id !== id) ?? prev);
  });

  return { comments, loading };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export function useEvents(role?: string) {
  const [events, setEvents] = useState<EventRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const studentOnly = role === 'student';

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const rows = await getJson<EventRow[]>(studentOnly ? '/api/events?role=student' : '/api/events');
        if (cancelled) return;
        setHasError(false);
        setEvents(rows);
      } catch {
        if (cancelled) return;
        setHasError(true);
        setEvents([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [studentOnly, attempt]);

  const refresh = useCallback(() => {
    setHasError(false);
    setLoading(true);
    setAttempt((a) => a + 1);
  }, []);
  useSocketRefresh(refresh);

  const qualifies = (row: EventRow) => !studentOnly || row.visibility === 'public';

  useRealtime<EventRow>('event:new', (row) => {
    if (!row?.id || !qualifies(row)) return;
    setEvents((prev) => {
      if (!prev || prev.some((e) => e.id === row.id)) return prev;
      return [...prev, row].sort((a, b) => a.event_date - b.event_date);
    });
  });
  useRealtime<EventRow>('event:updated', (row) => {
    if (!row?.id) return;
    setEvents((prev) =>
      prev?.map((e) => (e.id === row.id ? { ...e, ...row } : e)).filter((e) => qualifies(e)).sort((a, b) => a.event_date - b.event_date) ?? prev
    );
  });
  useRealtime<{ id: string }>('event:deleted', ({ id }) => {
    setEvents((prev) => prev?.filter((e) => e.id !== id) ?? prev);
  });

  return { events, loading, hasError, refresh };
}

export function useEventRegistrations(eventIds: string[], me: string) {
  const [regs, setRegs] = useState<Record<string, { count: number; registered: boolean }> | null>(null);
  const idsKey = eventIds.join('|');

  const refresh = useCallback((ids: string[]) => {
    if (ids.length === 0) {
      setRegs({});
      return;
    }
    getJson<EventRegistration[]>(`/api/events/registrations?eventIds=${encodeURIComponent(ids.join(','))}`)
      .then((rows) => {
        const map: Record<string, { count: number; registered: boolean }> = {};
        for (const id of ids) map[id] = { count: 0, registered: false };
        for (const r of rows) {
          const m = map[r.event_id];
          if (!m) continue;
          m.count += 1;
          if (r.user_email.toLowerCase() === me.toLowerCase()) m.registered = true;
        }
        setRegs(map);
      })
      .catch((error) => {
        console.error(error);
        setRegs({});
      });
  }, [me]);

  useEffect(() => {
    const ids = idsKey === '' ? [] : idsKey.split('|');
    refresh(ids);
  }, [idsKey, refresh]);
  useSocketRefresh(useCallback(() => {
    refresh(idsKey === '' ? [] : idsKey.split('|'));
  }, [idsKey, refresh]));

  useRealtime<{ event_id: string; action: 'add' | 'remove'; registration?: EventRegistration; user_email?: string }>(
    'event:registered',
    (payload) => {
      const eventId = payload?.event_id;
      if (!eventId) return;
      setRegs((prev) => {
        const m = prev?.[eventId];
        if (!prev || !m) return prev;
        if (payload.action === 'add') {
          const mine = (payload.registration?.user_email ?? '').toLowerCase() === me.toLowerCase();
          return { ...prev, [eventId]: { count: m.count + 1, registered: m.registered || mine } };
        }
        const mine = (payload.user_email ?? '').toLowerCase() === me.toLowerCase();
        return {
          ...prev,
          [eventId]: { count: Math.max(0, m.count - 1), registered: mine ? false : m.registered },
        };
      });
    }
  );

  return { registrations: regs };
}

// ---------------------------------------------------------------------------
// Timetable: current staff profile
// ---------------------------------------------------------------------------

export function useCurrentStaff() {
  const [staff, setStaff] = useState<StaffRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const record = await getCurrentStaff();
      setStaff(record);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load staff profile');
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  return { staff, loading, error, refresh: load };
}
