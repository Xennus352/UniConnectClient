import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import type { OrganizationalUnitRecord } from '@/components/shared/api';

interface UnitRow {
  _id: string;
  unitCode?: string;
  unitName?: string;
  unitType?: string;
  description?: string | null;
}

/** OrganizationalUnitRecord[] — readable by any authenticated role. */
export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const rows = await collection<UnitRow>(COL.organizationalUnits).find({}).sort({ unitCode: 1 }).toArray();
  const out: OrganizationalUnitRecord[] = rows.map((u) => ({
    unitId: u._id,
    unitCode: u.unitCode ?? '',
    unitName: u.unitName ?? '',
    unitType: u.unitType ?? '',
    description: u.description ?? null,
  }));
  return NextResponse.json(out);
}
