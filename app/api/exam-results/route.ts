import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, parseLimit } from '@/lib/route-helpers';
import type { ExamResultRow, ExamResultBatchRow } from '@/lib/types';

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Exam result records.
 *
 * - `?scope=mine` — the signed-in student's results, limited to published
 *   batches (or rows with no batch).
 * - otherwise staff-facing history: `?batch_id=&semester=&examType=&search=&offset=&limit=`
 *   → `{ rows, total }`.
 */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const url = new URL(request.url);
  const results = collection<ExamResultRow>(COL.examResults);
  const batches = collection<ExamResultBatchRow>(COL.examResultBatches);

  if (url.searchParams.get('scope') === 'mine') {
    const published = (
      await batches
        .find({ status: 'PUBLISHED' })
        .project<{ id: string }>({ id: 1 })
        .toArray()
    ).map((b) => b.id);

    const rows = await results
      .find({
        recipient_email: identity.email,
        $or: [{ batch_id: { $in: published } }, { batch_id: null }],
      })
      .sort({ created_at: -1 })
      .limit(100)
      .toArray();
    return NextResponse.json(rows);
  }

  const filter: Record<string, unknown> = {};
  const batchId = url.searchParams.get('batch_id');
  if (batchId) filter.batch_id = batchId;

  const semester = url.searchParams.get('semester');
  if (semester && semester !== 'ALL') filter.semester = semester;

  const examType = url.searchParams.get('examType');
  if (examType && examType !== 'ALL') {
    const ids = (
      await batches
        .find({ exam_type: examType })
        .project<{ id: string }>({ id: 1 })
        .toArray()
    ).map((b) => b.id);
    filter.batch_id = { $in: ids };
  }

  const search = (url.searchParams.get('search') ?? '').trim();
  if (search) {
    const re = new RegExp(escapeRegex(search), 'i');
    filter.$or = [{ roll_number: re }, { student_name: re }];
  }

  const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
  const limit = parseLimit(url.searchParams.get('limit'), 10, 200);

  const [rows, total] = await Promise.all([
    results.find(filter).sort({ created_at: -1 }).skip(offset).limit(limit).toArray(),
    results.countDocuments(filter),
  ]);
  return NextResponse.json({ rows, total });
}
