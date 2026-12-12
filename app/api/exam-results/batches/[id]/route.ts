import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, forbidden, notFound, badRequest } from '@/lib/route-helpers';
import { deleteFiles } from '@/lib/storage';
import { emitToAll, emitToUsers } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import { notify } from '@/lib/social';
import type { ExamResultRow, ExamResultBatchRow } from '@/lib/types';

type Ctx = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin' && identity.role !== 'student-affair') return forbidden('Not authorized');

  const { id } = await params;
  const body = await request.json().catch(() => null);
  const action = body?.action;
  if (action !== 'publish' && action !== 'archive' && action !== 'unarchive') {
    return badRequest('Invalid action');
  }

  const batches = collection<ExamResultBatchRow>(COL.examResultBatches);
  const batch = await batches.findOne({ _id: id });
  if (!batch) return notFound('Batch not found');

  if (action === 'publish') {
    await batches.updateOne({ _id: id }, { $set: { status: 'PUBLISHED' } });

    const rows = await collection<ExamResultRow>(COL.examResults)
      .find({ batch_id: id }, { projection: { recipient_email: 1 } })
      .toArray();

    const now = Date.now();
    await notify(
      rows.map((r) => ({
        recipient_email: r.recipient_email,
        recipient_role: null,
        type: 'exam-result',
        message: `Your ${batch.exam_type} results (${batch.semester}, ${batch.academic_year}) have been published!`,
        post_id: null,
        conversation_id: null,
        actor_email: identity.email,
        actor_name: identity.name,
        created_at: now,
        read: false,
      }))
    );

    emitToAll(RT.examResultBatch, { batch_id: id, action: 'publish', status: 'PUBLISHED' });
    emitToUsers(rows.map((r) => r.recipient_email), RT.examResultNew, { batch_id: id });
    return NextResponse.json({ batchId: id, status: 'PUBLISHED', notified: rows.length });
  }

  const status = action === 'archive' ? 'ARCHIVED' : 'PUBLISHED';
  await batches.updateOne({ _id: id }, { $set: { status } });
  emitToAll(RT.examResultBatch, { batch_id: id, action, status });
  return NextResponse.json({ batchId: id, status });
}

export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin' && identity.role !== 'student-affair') return forbidden('Not authorized');

  const { id } = await params;
  const rows = await collection<ExamResultRow>(COL.examResults).find({ batch_id: id }).toArray();

  await deleteFiles(rows.map((r) => r.storage_path).filter(Boolean));
  await collection<ExamResultRow>(COL.examResults).deleteMany({ batch_id: id });
  await collection<ExamResultBatchRow>(COL.examResultBatches).deleteOne({ _id: id });
  emitToAll(RT.examResultBatch, { batch_id: id, action: 'deleted' });

  return NextResponse.json({ deleted: rows.length });
}
