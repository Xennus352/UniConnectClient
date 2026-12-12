import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, parseLimit } from '@/lib/route-helpers';
import type { ExamResultBatchRow } from '@/lib/types';

/** Exam result batches, newest first (`?status=&limit=`). */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const url = new URL(request.url);
  const filter: Record<string, unknown> = {};
  const status = url.searchParams.get('status');
  if (status) filter.status = status;

  const limit = parseLimit(url.searchParams.get('limit'), 200, 500);
  const rows = await collection<ExamResultBatchRow>(COL.examResultBatches)
    .find(filter)
    .sort({ created_at: -1 })
    .limit(limit)
    .toArray();
  return NextResponse.json(rows);
}
