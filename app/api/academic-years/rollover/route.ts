import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { getDb } from '@/lib/mongo';
import { badRequest, forbidden, unauth } from '@/lib/route-helpers';
import { rolloverAcademicYear } from '@/lib/academic-year';

interface RolloverBody {
  dryRun?: unknown;
  /** Optional effective date, YYYY-MM-DD, for testing/backfills. */
  date?: unknown;
}

/**
 * POST /api/academic-years/rollover
 *
 * Admin-only manual trigger for the academic-year rollover described in
 * scripts/rollover-academic-year.ts. The operation is idempotent; pass
 * `{ "dryRun": true }` to preview the plan without writing.
 */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin') return forbidden('Admins only');

  const body = (await request.json().catch(() => null)) as RolloverBody | null;
  const dryRun = body?.dryRun === true;

  let when = new Date();
  if (typeof body?.date === 'string' && body.date.trim()) {
    const parsed = new Date(`${body.date.trim()}T12:00:00`);
    if (Number.isNaN(parsed.getTime())) return badRequest('date must be YYYY-MM-DD');
    when = parsed;
  }

  const report = await rolloverAcademicYear(getDb(), when, { dryRun });
  return NextResponse.json(report);
}
