import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import type { MajorRecord } from '@/components/shared/api';

interface MajorRow {
  _id: string;
  unitId?: string;
  majorCode?: string;
  majorName?: string;
}

interface UnitRow {
  _id: string;
  unitCode?: string;
  unitName?: string;
}

/** MajorRecord[] (unitCode/unitName joined from organizationalUnits). */
export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const majors = await collection<MajorRow>(COL.majors).find({}).sort({ majorCode: 1 }).toArray();
  const unitIds = [...new Set(majors.map((m) => m.unitId).filter((id): id is string => !!id))];
  const units = unitIds.length
    ? await collection<UnitRow>(COL.organizationalUnits).find({ _id: { $in: unitIds } }).toArray()
    : [];
  const unitById = new Map(units.map((u) => [u._id, u]));

  const out: MajorRecord[] = majors.map((m) => {
    const unit = m.unitId ? unitById.get(m.unitId) : undefined;
    return {
      majorId: m._id,
      unitId: m.unitId ?? '',
      unitCode: unit?.unitCode ?? '',
      majorCode: m.majorCode ?? '',
      majorName: m.majorName ?? '',
    };
  });
  return NextResponse.json(out);
}
