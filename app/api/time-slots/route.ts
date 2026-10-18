import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import { timeSlotToDto, type TimeSlotRow } from '@/lib/curriculum';

/** TimeSlotResponse[] — the persisted 6-period day; readable by any role. */
export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const rows = await collection<TimeSlotRow>(COL.timeSlots).find({}).sort({ displayOrder: 1, periodNo: 1 }).toArray();
  return NextResponse.json(rows.map(timeSlotToDto));
}
