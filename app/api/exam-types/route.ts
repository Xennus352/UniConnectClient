import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import { examTypeToDto, type ExamTypeRow } from '@/lib/curriculum';

/** ExamTypeResponse[] — readable by any authenticated role (generation scope picker). */
export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const rows = await collection<ExamTypeRow>(COL.examTypes).find({}).sort({ examTypeName: 1 }).toArray();
  return NextResponse.json(rows.map(examTypeToDto));
}
