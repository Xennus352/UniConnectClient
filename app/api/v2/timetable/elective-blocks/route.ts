import 'server-only';
import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { ensureV2Indexes, v2Collection, v2SharedReadOnlyCollection } from '@/lib/timetable-v2/db';
import {
  V2_COL,
  V2_SHARED_READONLY_COL,
  type V2ElectiveBlock,
  type V2MeetingType,
} from '@/lib/timetable-v2/types';

export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const semesterId = new URL(request.url).searchParams.get('semesterId');
  const filter: Record<string, unknown> = {};
  if (semesterId) filter.semesterId = semesterId;

  const rows = await v2Collection<V2ElectiveBlock>(V2_COL.electiveBlocks)
    .find(filter)
    .sort({ semesterNo: 1, blockCode: 1 })
    .toArray();
  return NextResponse.json(rows);
}

/**
 * Idempotent upsert of a V2 Elective Block (keyed by semesterId + blockCode).
 * Repeated calls with the same (semesterId, blockCode) never create duplicate blocks.
 */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ message: 'Invalid JSON body' }, { status: 400 });

  const blockCode = String(body.blockCode ?? '').trim().toUpperCase();
  const name = String(body.name ?? '').trim();
  const semesterId = String(body.semesterId ?? '').trim();
  const meetingType = String(body.meetingType ?? 'LAB').trim().toUpperCase() as V2MeetingType;
  const requiredPeriods = Number(body.requiredPeriods ?? 4);
  const sectionIds = Array.isArray(body.sectionIds)
    ? [...new Set(body.sectionIds.map((s) => String(s).trim()).filter(Boolean))]
    : [];
  const courseIds = Array.isArray(body.courseIds)
    ? [...new Set(body.courseIds.map((c) => String(c).trim()).filter(Boolean))]
    : [];

  if (!blockCode || !name || !semesterId || sectionIds.length === 0 || courseIds.length < 2) {
    return NextResponse.json(
      { message: 'blockCode, name, semesterId, at least 1 sectionId, and at least 2 courseIds are required' },
      { status: 400 },
    );
  }
  if (!Number.isInteger(requiredPeriods) || requiredPeriods <= 0 || requiredPeriods > 10) {
    return NextResponse.json({ message: 'requiredPeriods must be an integer between 1 and 10' }, { status: 400 });
  }

  const [semester, sectionDocs, courseDocs] = await Promise.all([
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.semesters).findOne({ _id: semesterId as never }),
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.sections)
      .find({ _id: { $in: sectionIds as never[] } })
      .toArray(),
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.courses)
      .find({ _id: { $in: courseIds as never[] } })
      .toArray(),
  ]);

  if (!semester) return NextResponse.json({ message: 'Semester not found' }, { status: 404 });
  if (courseDocs.length !== courseIds.length) {
    return NextResponse.json({ message: 'One or more alternative courses were not found in catalog' }, { status: 404 });
  }

  const semesterNo = Number(semester.semesterNo ?? 0);
  const year = Math.ceil(semesterNo / 2);
  const secById = new Map(sectionDocs.map((s) => [String(s._id), String(s.sectionName ?? s._id)]));
  const sortedSectionIds = [...sectionIds].sort();
  const sectionNames = sortedSectionIds.map((id) => secById.get(id) ?? id);
  const alternatives = courseDocs
    .map((c) => ({
      courseId: String(c._id),
      courseCode: String(c.courseCode ?? ''),
      courseName: String(c.courseName ?? ''),
    }))
    .sort((a, b) => a.courseCode.localeCompare(b.courseCode));

  const col = v2Collection<V2ElectiveBlock>(V2_COL.electiveBlocks);
  const nowIso = new Date().toISOString();
  const existing = await col.findOne({ semesterId, blockCode });

  const doc: V2ElectiveBlock = {
    _id: existing?._id ?? `v2eb-${crypto.randomUUID()}`,
    blockCode,
    name,
    semesterId,
    semesterNo,
    year,
    meetingType,
    requiredPeriods,
    sectionIds: sortedSectionIds,
    sectionNames,
    alternatives,
    status: 'active',
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
  };

  if (existing) {
    await col.updateOne({ _id: existing._id }, { $set: doc });
  } else {
    await col.insertOne(doc);
  }

  return NextResponse.json(doc, { status: existing ? 200 : 201 });
}
