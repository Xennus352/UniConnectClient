import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import type { AcademicTermRecord } from '@/components/shared/api';
import type { ExamTypeRow } from '@/lib/curriculum';

interface AcademicTermRow {
  _id: string;
  academicYear?: number | string | null;
  startDate?: string | Date | null;
  endDate?: string | Date | null;
  status?: string | null;
  examTypeId?: string | null;
}

function dateString(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return value;
}

/** AcademicTermRecord[] — readable by any authenticated role (people pickers). */
export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const rows = await collection<AcademicTermRow>(COL.academicTerms)
    .find({})
    .sort({ academicYear: -1 })
    .toArray();
  // The exam type name tells the client whether a term is a Midterm or a
  // Final term — the client uses it to decide which semesters it covers.
  const examTypes = await collection<ExamTypeRow>(COL.examTypes).find({}).toArray();
  const examTypeNames = new Map(examTypes.map((e) => [e._id, e.examTypeName]));
  const out: AcademicTermRecord[] = rows.map((t) => ({
    termId: t._id,
    academicYear: Number(t.academicYear) || 0,
    startDate: dateString(t.startDate),
    endDate: dateString(t.endDate),
    status: t.status ?? 'ACTIVE',
    examTypeId: t.examTypeId ?? null,
    examTypeName: t.examTypeId ? examTypeNames.get(t.examTypeId) ?? null : null,
  }));
  return NextResponse.json(out);
}
