import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, forbidden, notFound, badRequest } from '@/lib/route-helpers';
import type { FinanceRecord, FinanceRecordType } from '@/lib/types';

type Ctx = { params: Promise<{ id: string }> };

const TYPES: FinanceRecordType[] = ['income', 'expense'];

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export async function PATCH(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin') return forbidden('Only administrators can edit finance records');

  const { id } = await params;
  const records = collection<FinanceRecord>(COL.financeRecords);
  const existing = await records.findOne({ _id: id });
  if (!existing) return notFound('Finance record not found');

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return badRequest('Invalid payload');

  const update: Partial<FinanceRecord> = { updated_at: Date.now() };

  if ('title' in body) {
    const title = cleanText(body.title, 120);
    if (!title) return badRequest('Title is required');
    update.title = title;
  }
  if ('type' in body) {
    if (!TYPES.includes(body.type)) return badRequest('Type must be income or expense');
    update.type = body.type as FinanceRecordType;
  }
  if ('amount' in body) {
    const n = Number(body.amount);
    if (!Number.isFinite(n) || n <= 0 || n > 1_000_000_000_000) return badRequest('Amount must be a positive number');
    update.amount = Math.round(n * 100) / 100;
  }
  if ('category' in body) update.category = cleanText(body.category, 60) || 'Other';
  if ('recordDate' in body) {
    const d = Number(body.recordDate);
    if (!Number.isFinite(d) || d <= 0) return badRequest('A valid record date is required');
    update.record_date = d;
  }
  if ('reference' in body) update.reference = cleanText(body.reference, 80) || null;
  if ('description' in body) update.description = cleanText(body.description, 500) || null;

  await records.updateOne({ _id: id }, { $set: update });
  const record = await records.findOne({ _id: id });
  return NextResponse.json({ record });
}

export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin') return forbidden('Only administrators can delete finance records');

  const { id } = await params;
  const result = await collection<FinanceRecord>(COL.financeRecords).deleteOne({ _id: id });
  if (result.deletedCount === 0) return notFound('Finance record not found');
  return NextResponse.json({ ok: true });
}
