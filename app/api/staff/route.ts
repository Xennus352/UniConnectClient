import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import { staffToDto, type StaffRow } from '@/lib/academic';

/** StaffRecord[] — readable by any authenticated role (people pickers). */
export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const rows = await collection<StaffRow>(COL.staff).find({}).sort({ staffNo: 1 }).toArray();
  return NextResponse.json(rows.map(staffToDto));
}
