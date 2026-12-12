import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import type { SemesterRecord } from '@/components/shared/api';

interface SemesterRow {
  _id: string;
  semesterNo?: number;
}

/** SemesterRecord[] — readable by any authenticated role (people pickers). */
export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const rows = await collection<SemesterRow>(COL.semesters).find({}).sort({ semesterNo: 1 }).toArray();
  const out: SemesterRecord[] = rows.map((s) => ({
    semesterId: s._id,
    semesterNo: s.semesterNo ?? 0,
  }));
  return NextResponse.json(out);
}
