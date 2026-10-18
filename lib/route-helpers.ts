import 'server-only';
import { NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';

export const unauth = () => NextResponse.json({ message: 'Not authenticated' }, { status: 401 });

export const badRequest = (message: string) => NextResponse.json({ message }, { status: 400 });
export const forbidden = (message: string) => NextResponse.json({ message }, { status: 403 });
export const notFound = (message: string) => NextResponse.json({ message }, { status: 404 });

/**
 * Add the uuid `id` (mirroring the old Supabase `id` column) to a document.
 * Mongo uses the same string as `_id` (not an ObjectId) for these collections.
 */
export function withId<T extends Record<string, unknown>>(fields: T): T & { _id: string; id: string } {
  const id = randomUUID();
  return { _id: id, id, ...fields };
}

export function parseLimit(value: string | null, fallback: number, max = 100): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

/** Accept either an absolute https URL or a locally-stored /api/files/ URL. */
export function isMediaUrl(value: unknown): value is string {
  return typeof value === 'string' && (value.startsWith('https://') || value.startsWith('/api/files/'));
}
