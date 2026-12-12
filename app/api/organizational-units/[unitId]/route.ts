import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import type { OrganizationalUnitRecord } from '@/components/shared/api';

type Ctx = { params: Promise<{ unitId: string }> };

interface UnitRow {
  _id: string;
  unitCode?: string;
  unitName?: string;
  unitType?: string;
  description?: string | null;
}

/** OrganizationalUnitRecord of one unit — readable by any authenticated role. */
export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { unitId } = await params;
  const unit = await collection<UnitRow>(COL.organizationalUnits).findOne({ _id: unitId });
  if (!unit) return notFound('Organizational unit not found');

  const out: OrganizationalUnitRecord = {
    unitId: unit._id,
    unitCode: unit.unitCode ?? '',
    unitName: unit.unitName ?? '',
    unitType: unit.unitType ?? '',
    description: unit.description ?? null,
  };
  return NextResponse.json(out);
}
