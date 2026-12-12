import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { staffToDto, type StaffRow } from '@/lib/academic';

type Ctx = { params: Promise<{ unitId: string }> };

/** StaffRecord[] of one unit (people picker) — readable by any authenticated role. */
export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { unitId } = await params;
  const unit = await collection<{ _id: string }>(COL.organizationalUnits).findOne({ _id: unitId });
  if (!unit) return notFound('Organizational unit not found');

  const rows = await collection<StaffRow>(COL.staff).find({ unitId }).sort({ staffNo: 1 }).toArray();
  return NextResponse.json(rows.map(staffToDto));
}
