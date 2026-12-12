import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { withId, unauth, forbidden, badRequest } from '@/lib/route-helpers';
import type { FinanceRecord, FinanceRecordType } from '@/lib/types';

export const FINANCE_CATEGORIES = [
  'Tuition',
  'Grants',
  'Salaries',
  'Facilities',
  'Equipment',
  'Library',
  'Utilities',
  'Events',
  'Other',
] as const;

const TYPES: FinanceRecordType[] = ['income', 'expense'];

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function cleanAmount(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 1_000_000_000_000) return null;
  return Math.round(n * 100) / 100;
}

export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin') return forbidden('Only administrators can view finance records');

  const rows = await collection<FinanceRecord>(COL.financeRecords)
    .find({})
    .sort({ record_date: -1, created_at: -1 })
    .limit(500)
    .toArray();

  const income = rows.filter((r) => r.type === 'income').reduce((sum, r) => sum + r.amount, 0);
  const expense = rows.filter((r) => r.type === 'expense').reduce((sum, r) => sum + r.amount, 0);

  return NextResponse.json({
    rows,
    summary: {
      income: Math.round(income * 100) / 100,
      expense: Math.round(expense * 100) / 100,
      balance: Math.round((income - expense) * 100) / 100,
      count: rows.length,
    },
    categories: FINANCE_CATEGORIES,
  });
}

export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin') return forbidden('Only administrators can record finance entries');

  const body = await request.json().catch(() => null);
  const title = cleanText(body?.title, 120);
  if (!title) return badRequest('Title is required');

  const type = TYPES.includes(body?.type) ? (body.type as FinanceRecordType) : null;
  if (!type) return badRequest('Type must be income or expense');

  const amount = cleanAmount(body?.amount);
  if (amount === null) return badRequest('Amount must be a positive number');

  const category = cleanText(body?.category, 60) || 'Other';
  const recordDate = Number(body?.recordDate);
  if (!Number.isFinite(recordDate) || recordDate <= 0) return badRequest('A valid record date is required');

  const now = Date.now();
  const record = withId<Omit<FinanceRecord, '_id' | 'id'>>({
    title,
    type,
    category,
    amount,
    currency: 'MMK',
    record_date: recordDate,
    reference: cleanText(body?.reference, 80) || null,
    description: cleanText(body?.description, 500) || null,
    created_by: identity.email,
    created_by_name: identity.name,
    created_at: now,
    updated_at: now,
  }) as FinanceRecord;

  await collection<FinanceRecord>(COL.financeRecords).insertOne(record);
  return NextResponse.json({ record }, { status: 201 });
}
