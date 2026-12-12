import 'server-only';
import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { validateCombinedClassInput } from '@/lib/timetable-v2/combined-class';
import { ensureV2Indexes, v2Collection, v2SharedReadOnlyCollection } from '@/lib/timetable-v2/db';
import {
  V2_COL,
  V2_SHARED_READONLY_COL,
  type V2CombinedClass,
  type V2RoomRef,
} from '@/lib/timetable-v2/types';

export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const semesterId = new URL(request.url).searchParams.get('semesterId');
  const filter: Record<string, unknown> = {};
  if (semesterId) filter.semesterId = semesterId;

  const rows = await v2Collection<V2CombinedClass>(V2_COL.combinedClasses)
    .find(filter)
    .sort({ semesterNo: 1, courseCode: 1 })
    .toArray();
  return NextResponse.json(rows);
}

export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ message: 'Invalid JSON body' }, { status: 400 });

  const courseId = String(body.courseId ?? '').trim();
  const semesterId = String(body.semesterId ?? '').trim();
  const meetingType = String(body.meetingType ?? 'LECTURE').trim().toUpperCase();
  const sectionIds = Array.isArray(body.sectionIds)
    ? [...new Set(body.sectionIds.map((s) => String(s).trim()).filter(Boolean))]
    : [];
  const staffIds = Array.isArray(body.staffIds)
    ? [...new Set(body.staffIds.map((s) => String(s).trim()).filter(Boolean))]
    : [];

  const [course, semester, sectionDocs, staffDocs, roomDocs] = await Promise.all([
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.courses).findOne({ _id: courseId as never }),
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.semesters).findOne({ _id: semesterId as never }),
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.sections)
      .find({ _id: { $in: sectionIds as never[] } })
      .toArray(),
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.staff)
      .find({ _id: { $in: staffIds as never[] } })
      .toArray(),
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.rooms).find({}).toArray(),
  ]);

  if (!course) return NextResponse.json({ message: 'Course not found' }, { status: 404 });
  if (!semester) return NextResponse.json({ message: 'Semester not found' }, { status: 404 });

  const rooms: V2RoomRef[] = roomDocs.map((r) => ({
    _id: String(r._id),
    roomNumber: String(r.roomNumber ?? ''),
    roomType: String(r.roomType ?? 'CLASS') as V2RoomRef['roomType'],
    building: String(r.building ?? 'MAIN') as V2RoomRef['building'],
    capacity: Number(r.capacity ?? 60),
    isActive: r.isActive !== false,
  }));

  const issues = validateCombinedClassInput({
    courseId,
    courseCode: String(course.courseCode ?? ''),
    semesterId,
    semesterNo: Number(semester.semesterNo ?? 0),
    meetingType,
    sectionIds,
    staffIds,
    rooms,
  });
  if (issues.length > 0) {
    return NextResponse.json({ message: issues[0].message, issues }, { status: 400 });
  }

  const secById = new Map(sectionDocs.map((s) => [String(s._id), String(s.sectionName ?? s._id)]));
  const stById = new Map(staffDocs.map((s) => [String(s._id), String(s.staffName ?? s._id)]));
  const sortedSectionIds = [...sectionIds].sort((a, b) =>
    (secById.get(a) ?? a).localeCompare(secById.get(b) ?? b),
  );
  const sectionNames = sortedSectionIds.map((id) => secById.get(id) ?? id);
  const sortedStaffIds = [...staffIds].sort();
  const staffNames = sortedStaffIds.map((id) => stById.get(id) ?? id);

  const nowIso = new Date().toISOString();
  const doc: V2CombinedClass = {
    _id: `v2cc-${crypto.randomUUID()}`,
    courseId,
    courseCode: String(course.courseCode ?? ''),
    courseName: String(course.courseName ?? ''),
    semesterId,
    semesterNo: Number(semester.semesterNo ?? 0),
    meetingType: 'LECTURE',
    sectionIds: sortedSectionIds,
    sectionNames,
    staffIds: sortedStaffIds,
    staffNames,
    groupName: `${course.courseCode} (${sectionNames.join('+')})`,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  await v2Collection<V2CombinedClass>(V2_COL.combinedClasses).insertOne(doc);
  return NextResponse.json(doc, { status: 201 });
}
