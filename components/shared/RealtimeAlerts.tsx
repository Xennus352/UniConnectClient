'use client';

import { useEffect, useRef } from 'react';
import { useRealtime } from '@/lib/realtime/client';
import { useSession } from './session';
import { toast } from 'sonner';
import { Heart, MessageSquare, Share2, UserPlus, CalendarCheck, ShieldCheck, Mail, FileText } from 'lucide-react';
import { usePathname } from 'next/navigation';

interface ToastNotification {
  id: string;
  type: string;
  message: string;
  created_at: number;
  read: boolean;
  recipient_email: string | null;
  recipient_role: string | null;
  post_id?: string | null;
  activity_id?: string | null;
}

const TYPE_META: Record<string, { icon: React.ReactNode }> = {
  like: { icon: <Heart size={15} /> },
  comment: { icon: <MessageSquare size={15} /> },
  share: { icon: <Share2 size={15} /> },
  message: { icon: <Mail size={15} /> },
  follow: { icon: <UserPlus size={15} /> },
  event: { icon: <CalendarCheck size={15} /> },
  moderation: { icon: <ShieldCheck size={15} /> },
  'exam-result': { icon: <FileText size={15} /> },
};

function destinationFor(n: ToastNotification, role: string): { path: string } | null {
  const base = `/${role || 'student'}`;
  switch (n.type) {
    case 'message':
      return { path: `${base}/messages` };
    case 'exam-result':
      return { path: `${base}/exam-results` };
    case 'event':
      return { path: `${base}/events` };
    case 'like':
    case 'comment':
    case 'share':
      if (n.type === 'share' && n.activity_id) return { path: `${base}/activity` };
      return { path: `${base}/feed` };
    case 'follow':
      return { path: `${base}/notifications` };
    case 'moderation':
      return { path: n.post_id ? `${base}/feed` : `${base}/notifications` };
    default:
      return { path: `${base}/notifications` };
  }
}

export default function RealtimeAlerts() {
  const { user: session } = useSession();
  const me = session?.email ?? '';
  const myRole = session?.role ?? '';
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);

  useEffect(() => {
    pathnameRef.current = pathname;
  }, [pathname]);

  const seenRef = useRef<Set<string>>(new Set());

  useRealtime<ToastNotification>('notification:new', (n) => {
    if (!me || !n?.id) return;
    const isMine = n.recipient_email === me || (myRole && n.recipient_role === myRole);
    if (!isMine || n.read) return;
    if (seenRef.current.has(n.id)) return;
    seenRef.current.add(n.id);
    const dest = destinationFor(n, myRole);
    if (dest && pathnameRef.current === dest.path) return;
    const meta = TYPE_META[n.type] ?? TYPE_META.event;
    toast(n.message, {
      icon: meta.icon,
      action: dest
        ? {
            label: 'View',
            onClick: () => {
              window.location.href = dest.path;
            },
          }
        : undefined,
    });
  });

  return null;
}
