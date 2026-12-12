import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { validateCombinedClassInput } from '@/lib/timetable-v2/combined-class';
import { ensureV2Indexes, v2Collection, v2SharedReadOnlyCollection } from '@/lib/timetable-v2/db';
import { V2_COL, V2_SHARED_READONLY_COL, type V2CombinedClass } from '@/lib/timetable-v2/types';

type Ctx = { params: Promise<{ id: string }> };

export async function PUT(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const { id } = await params;
  const col = v2Collection<V2CombinedClass>(V2_COL.combinedClasses);
  const existing = await col.findOne({ _id: id });
  if (!existing) return NextResponse.json({ message: 'V2 Combined Class not found' }, { status: 404 });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ message: 'Invalid JSON body' }, { status: 400 });

  const meetingType = String(body.meetingType ?? 'LECTURE').trim().toUpperCase();
  const sectionIds = Array.isArray(body.sectionIds)
    ? [...new Set(body.sectionIds.map((s) => String(s).trim()).filter(Boolean))]
    : existing.sectionIds;
  const staffIds = Array.isArray(body.staffIds)
    ? [...new Set(body.staffIds.map((s) => String(s).trim()).filter(Boolean))]
    : existing.staffIds;

  const issues = validateCombinedClassInput({
    courseId: existing.courseId,
    courseCode: existing.courseCode,
    semesterId: existing.semesterId,
    semesterNo: existing.semesterNo,
    meetingType,
    sectionIds,
    staffIds,
  });
  if (issues.length > 0) {
    return NextResponse.json({ message: issues[0].message, issues }, { status: 400 });
  }

  const [sectionDocs, staffDocs] = await Promise.all([
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.sections)
      .find({ _id: { $in: sectionIds as never[] } })
      .toArray(),
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.staff)
      .find({ _id: { $in: staffIds as never[] } })
      .toArray(),
  ]);
  const secById = new Map(sectionDocs.map((s) => [String(s._id), String(s.sectionName ?? s._id)]));
  const stById = new Map(staffDocs.map((s) => [String(s._id), String(s.staffName ?? s._id)]));
  const sortedSectionIds = [...sectionIds].sort((a, b) =>
    (secById.get(a) ?? a).localeCompare(secById.get(b) ?? b),
  );
  const sectionNames = sortedSectionIds.map((sid) => secById.get(sid) ?? sid);
  const sortedStaffIds = [...staffIds].sort();
  const staffNames = sortedStaffIds.map((sid) => stById.get(sid) ?? sid);

  const updated: V2CombinedClass = {
    ...existing,
    meetingType: 'LECTURE',
    sectionIds: sortedSectionIds,
    sectionNames,
    staffIds: sortedStaffIds,
    staffNames,
    groupName: `${existing.courseCode} (${sectionNames.join('+')})`,
    updatedAt: new Date().toISOString(),
  };

  await col.updateOne({ _id: id }, { $set: updated });
  return NextResponse.json(updated);
}

export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const { id } = await params;
  const res = await v2Collection<V2CombinedClass>(V2_COL.combinedClasses).deleteOne({ _id: id });
  if (res.deletedCount === 0) return NextResponse.json({ message: 'V2 Combined Class not found' }, { status: 404 });
  return new NextResponse(null, { status: 204 });
}
