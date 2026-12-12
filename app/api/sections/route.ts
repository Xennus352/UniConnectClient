import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import type { SectionRecord } from '@/components/shared/api';

interface SectionRow {
  _id: string;
  sectionName?: string;
}

/** SectionRecord[] — readable by any authenticated role (people pickers). */
export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const rows = await collection<SectionRow>(COL.sections).find({}).sort({ sectionName: 1 }).toArray();
  const out: SectionRecord[] = rows.map((s) => ({
    sectionId: s._id,
    sectionName: s.sectionName ?? '',
  }));
  return NextResponse.json(out);
}
