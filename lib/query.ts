/**
 * TanStack Query hooks for UniConnect.
 *
 * These wrap the existing REST API routes (+ Socket.IO where relevant)
 * so components can fetch authoritative state with caching, stale-while-revalidate,
 * and refetch-on-focus — while the existing `lib/hooks.ts` handles realtime subscriptions.
 *
 * Usage: import { useMe, useUsers, useConversations } from '@/lib/query';
 *
 * Tip: Keep the existing `lib/hooks.ts` hooks for realtime-dependent data,
 * and use these TanQuery hooks for initial data + refetch-on-focus scenarios.
 */

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { NextRequest } from 'next/server';

// ---------- Query keys (unique, stable strings) ----------

function api(path: string, init?: RequestInit) {
  return async (): Promise<any> => {
    const res = await fetch(path, { credentials: 'include', ...init });
    if (!res.ok) throw new Error(`API ${res.status}`);
    return res.json();
  };
}

// Client-side key generators (must match server-side if serialized)
export const queryKeys = {
  me: ['me'] as const,
  users: ['users'] as const,
  students: ['students'] as const,
  staff: ['staff'] as const,
  conversations: ['conversations'] as const,
  posts: ['posts'] as const,
  session: ['session'] as const,
} as const;

// ---------- Mutations (login / register) ----------

export function useLoginMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (credentials: { email: string; password: string }) => {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(credentials),
        credentials: 'include', // sends httpOnly cookie
      });
      if (!res.ok) throw new Error('Login failed');
      return res.json(); // { role, email, name, path }
    },
    onSuccess: () => {
      // Invalidate / re-fetch so UI updates with the new session
      queryClient.invalidateQueries({ queryKey: queryKeys.me });
      queryClient.invalidateQueries({ queryKey: queryKeys.session });
    },
  });
}

export function useRegisterStudentMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (data: {
      email: string;
      password: string;
      studentName: string;
      rollNo: string;
      majorCode?: string;
      semesterNo?: number;
      sectionName?: string;
    }) => {
      const res = await fetch('/api/students/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
        credentials: 'include',
      });
      if (!res.ok) throw new Error('Student registration failed');
      return res.json(); // { ok, user }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.me });
      queryClient.invalidateQueries({ queryKey: queryKeys.users });
    },
  });
}

export function useRegisterStaffMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (data: {
      email: string;
      password: string;
      staffName: string;
      staffNo: string;
      unitName: string;
    }) => {
      const res = await fetch('/api/staff/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
        credentials: 'include',
      });
      if (!res.ok) throw new Error('Staff registration failed');
      return res.json(); // { ok, user }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.me });
    },
  });
}

// ---------- Queries ----------

export function useMe() {
  return useQuery({
    queryKey: queryKeys.me,
    // Server ensures 401 when no cookie; client handles gracefully
    queryFn: api('/api/session'),
    staleTime: 10_000,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });
}

export function useUsers(filters?: { role?: string; activeOnly?: boolean }) {
  return useQuery({
    queryKey: ['users', filters] as const,
    queryFn: async () => {
      const params = new URLSearchParams();
      if (filters?.role) params.append('role', filters.role);
      if (filters?.activeOnly === false) params.append('active', '0');
      const q = params.toString() ? `?${params}` : '';
      return api(`/api/users${q}`)();
    },
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: 2,
  });
}

export function useStudents(filters?: { role?: string; activeOnly?: boolean }) {
  return useQuery({
    queryKey: ['students', filters] as const,
    queryFn: async () => {
      const params = new URLSearchParams();
      if (filters?.role) params.append('role', filters.role);
      if (filters?.activeOnly === false) params.append('active', '0');
      const q = params.toString() ? `?${params}` : '';
      return api(`/api/students${q}`)();
    },
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: 2,
  });
}

export function useStaff(filters?: { role?: string; activeOnly?: boolean }) {
  return useQuery({
    queryKey: ['staff', filters] as const,
    queryFn: async () => {
      const params = new URLSearchParams();
      if (filters?.role) params.append('role', filters.role);
      if (filters?.activeOnly === false) params.append('active', '0');
      const q = params.toString() ? `?${params}` : '';
      return api(`/api/staff${q}`)();
    },
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: 2,
  });
}

export function useConversations(overrides?: { conversationId?: string }) {
  return useQuery({
    queryKey: ['conversations', overrides] as const,
    queryFn: async () => {
      const path = overrides?.conversationId ? `/api/conversations/${overrides.conversationId}` : '/api/conversations';
      return api(path)();
    },
    staleTime: 15_000,
    refetchInterval: 30_000,
    retry: 1,
  });
}

export function usePosts(filters?: { onlyOwn?: boolean }) {
  return useQuery({
    queryKey: ['posts', filters] as const,
    queryFn: async () => {
      const params = new URLSearchParams();
      if (filters?.onlyOwn) params.append('onlyOwn', '1');
      const q = params.toString() ? `?${params}` : '';
      return api(`/api/posts${q}`)();
    },
    staleTime: 15_000,
    refetchInterval: 30_000,
    retry: 1,
  });
}

// ---------- Helpful exported types ----------

export type { SessionIdentity } from '@/lib/auth';