import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * Liveness + database check for the Next.js production server.
 * Snapshots the Mongo connection and reports a dependency-free status.
 * Safe to expose: reveals no data, no paths, no identities.
 */
export async function GET() {
  try {
    const { getDb } = await import('@/lib/mongo');
    const ok = await getDb().admin().ping();
    return NextResponse.json({
      ok: true,
      checks: { mongodb: 'up', ping: ok.ok === 1 ? 'ok' : 'degraded' },
      timestamp: new Date().toISOString(),
    });
  } catch {
    return NextResponse.json(
      { ok: false, checks: { mongodb: 'down' }, timestamp: new Date().toISOString() },
      { status: 503 },
    );
  }
}
