import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { ensureV2Indexes, v2Collection, v2SharedReadOnlyCollection } from '@/lib/timetable-v2/db';
import { V2_COL, V2_SHARED_READONLY_COL, type V2TeachingAssignment } from '@/lib/timetable-v2/types';

type Ctx = { params: Promise<{ id: string }> };

export async function PUT(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const { id } = await params;
  const col = v2Collection<V2TeachingAssignment>(V2_COL.teachingAssignments);
  const existing = await col.findOne({ _id: id });
  if (!existing) return NextResponse.json({ message: 'V2 Teaching Assignment not found' }, { status: 404 });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ message: 'Invalid JSON body' }, { status: 400 });

  const staffIds = Array.isArray(body.staffIds)
    ? [...new Set(body.staffIds.map((s) => String(s).trim()).filter(Boolean))]
    : [];
  if (staffIds.length === 0) {
    return NextResponse.json({ message: 'At least one lecturer staffId is required' }, { status: 400 });
  }

  const staffDocs = await v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.staff)
    .find({ _id: { $in: staffIds as never[] } })
    .toArray();
  const stById = new Map(staffDocs.map((s) => [String(s._id), String(s.staffName ?? s._id)]));
  const sortedStaffIds = [...staffIds].sort();
  const staffNames = sortedStaffIds.map((sid) => stById.get(sid) ?? sid);

  const updated: V2TeachingAssignment = {
    ...existing,
    staffIds: sortedStaffIds,
    staffNames,
    updatedAt: new Date().toISOString(),
  };
  await col.updateOne({ _id: id }, { $set: { staffIds: sortedStaffIds, staffNames, updatedAt: updated.updatedAt } });
  return NextResponse.json(updated);
}

export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const { id } = await params;
  const res = await v2Collection<V2TeachingAssignment>(V2_COL.teachingAssignments).deleteOne({ _id: id });
  if (res.deletedCount === 0) return NextResponse.json({ message: 'V2 Teaching Assignment not found' }, { status: 404 });
  return new NextResponse(null, { status: 204 });
}
