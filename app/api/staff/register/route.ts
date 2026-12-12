import 'server-only';
import { NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { collection, COL } from '@/lib/mongo';
import { staffToDto, type StaffRow, type UserRow } from '@/lib/academic';
import { getSessionIdentity } from '@/lib/auth';

interface OrgUnitRow {
  _id: string;
  unitName?: string;
}

async function generateNextStaffNo(): Promise<string> {
  const existing = await collection<StaffRow>(COL.staff)
    .find({}, { projection: { staffNo: 1 } })
    .toArray();
  let maxNum = 0;
  for (const row of existing) {
    const m = typeof row.staffNo === 'string' ? row.staffNo.match(/(\d+)$/) : null;
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  return `STF${String(maxNum + 1).padStart(4, '0')}`;
}

export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) {
    return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  }
  if (identity.role !== 'admin' && identity.role !== 'student-affair') {
    return NextResponse.json({ message: 'Admin or Student Affairs only' }, { status: 403 });
  }

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) {
    return NextResponse.json({ message: 'Invalid request body' }, { status: 400 });
  }

  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const staffName = typeof body.staffName === 'string' ? body.staffName.trim() : '';
  const requestedStaffNo = typeof body.staffNo === 'string' ? body.staffNo.trim() : '';
  const unitId = typeof body.unitId === 'string' ? body.unitId.trim() : '';
  const requestedUnitName = typeof body.unitName === 'string' ? body.unitName.trim() : '';
  const phoneNo = typeof body.phoneNo === 'string' && body.phoneNo.trim() ? body.phoneNo.trim() : null;
  const address = typeof body.address === 'string' && body.address.trim() ? body.address.trim() : null;
  const joinedAt = typeof body.joinedAt === 'string' && body.joinedAt.trim() ? body.joinedAt.trim() : null;
  const batchYear = typeof body.batchYear === 'number' && Number.isFinite(body.batchYear) ? body.batchYear : null;
  const isActive = typeof body.isActive === 'boolean' ? body.isActive : true;
  const rawPositions = Array.isArray(body.positionNames)
    ? body.positionNames
    : Array.isArray(body.positions)
      ? body.positions
      : [];
  const positions = [...new Set(rawPositions.filter((p): p is string => typeof p === 'string' && p.trim().length > 0))];

  if (!email || !password || !staffName) {
    return NextResponse.json(
      { message: 'Missing required fields (email, password, staffName)' },
      { status: 400 },
    );
  }

  const users = collection<UserRow>(COL.users);
  const existing = await users.findOne({ email });
  if (existing) {
    return NextResponse.json({ message: 'Email already registered' }, { status: 409 });
  }

  let unitName = requestedUnitName;
  if (unitId && !unitName) {
    const unit = await collection<OrgUnitRow>(COL.organizationalUnits).findOne({ _id: unitId });
    if (unit?.unitName) unitName = unit.unitName;
  }

  const staffNo = requestedStaffNo || (await generateNextStaffNo());
  const staffId = `staff-${staffNo}`;
  const passwordHash = await bcrypt.hash(password, 10);
  const userId = crypto.randomUUID();

  await users.insertOne({
    _id: userId,
    email,
    passwordHash,
    roleName: 'STAFF',
    isActive,
    registrationStatus: 'APPROVED',
    createdAt: new Date(),
  } as UserRow);

  const staffDoc: StaffRow = {
    _id: staffId,
    userId,
    staffNo,
    staffName,
    phoneNo,
    batchYear,
    address,
    unitId,
    unitName,
    joinedAt,
    leftDate: null,
    positions,
  };
  await collection<StaffRow>(COL.staff).insertOne(staffDoc);

  return NextResponse.json(staffToDto(staffDoc), { status: 201 });
}
