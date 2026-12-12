import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import type { MajorRecord } from '@/components/shared/api';

type Ctx = { params: Promise<{ unitId: string }> };

interface UnitRow {
  _id: string;
  unitCode?: string;
  unitName?: string;
}

interface MajorRow {
  _id: string;
  unitId?: string;
  majorCode?: string;
  majorName?: string;
}

/** MajorRecord[] of one unit (people picker) — readable by any authenticated role. */
export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { unitId } = await params;
  const unit = await collection<UnitRow>(COL.organizationalUnits).findOne({ _id: unitId });
  if (!unit) return notFound('Organizational unit not found');

  const rows = await collection<MajorRow>(COL.majors).find({ unitId }).sort({ majorCode: 1 }).toArray();
  const out: MajorRecord[] = rows.map((m) => ({
    majorId: m._id,
    unitId: m.unitId ?? unit._id,
    unitCode: unit.unitCode ?? '',
    majorCode: m.majorCode ?? '',
    majorName: m.majorName ?? '',
  }));
  return NextResponse.json(out);
}
