import 'server-only';
import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import {
  defaultRoomTypeForMeetingType,
  resolveCmrDistribution,
  validateCmrRecord,
} from '@/lib/timetable-v2/cmr-distribution';
import { ensureV2Indexes, v2Collection, v2SharedReadOnlyCollection } from '@/lib/timetable-v2/db';
import {
  V2_COL,
  V2_MEETING_TYPES,
  V2_SHARED_READONLY_COL,
  type V2CourseMeetingRequirement,
  type V2MeetingType,
} from '@/lib/timetable-v2/types';

export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const url = new URL(request.url);
  const semesterId = url.searchParams.get('semesterId');
  const filter: Record<string, unknown> = {};
  if (semesterId) filter.semesterId = semesterId;

  const rows = await v2Collection<V2CourseMeetingRequirement>(V2_COL.cmr)
    .find(filter)
    .sort({ semesterNo: 1, courseCode: 1, meetingType: 1 })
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
  const sectionId = body.sectionId ? String(body.sectionId).trim() : null;
  const meetingType = String(body.meetingType ?? '').trim().toUpperCase() as V2MeetingType;
  const totalWeeklyPeriods = Number(body.totalWeeklyPeriods);
  const weeklySessionFrequency =
    body.weeklySessionFrequency !== undefined && body.weeklySessionFrequency !== null && body.weeklySessionFrequency !== ''
      ? Number(body.weeklySessionFrequency)
      : null;
  const periodsPerSession =
    body.periodsPerSession !== undefined && body.periodsPerSession !== null && body.periodsPerSession !== ''
      ? Number(body.periodsPerSession)
      : null;
  const requestedCombinedEligible = Boolean(body.combinedEligible);

  if (!courseId || !semesterId) {
    return NextResponse.json({ message: 'courseId and semesterId are required' }, { status: 400 });
  }
  if (!V2_MEETING_TYPES.includes(meetingType)) {
    return NextResponse.json({ message: 'meetingType must be LECTURE, LAB, PRACTICAL, or LISTENING' }, { status: 400 });
  }
  if (meetingType !== 'LECTURE' && requestedCombinedEligible) {
    return NextResponse.json(
      { message: `Combined Class eligibility is only allowed for LECTURE, not ${meetingType}` },
      { status: 400 },
    );
  }

  const [course, semester, section] = await Promise.all([
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.courses).findOne({ _id: courseId as never }),
    v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.semesters).findOne({ _id: semesterId as never }),
    sectionId
      ? v2SharedReadOnlyCollection(V2_SHARED_READONLY_COL.sections).findOne({ _id: sectionId as never })
      : Promise.resolve(null),
  ]);

  if (!course) return NextResponse.json({ message: 'Course not found' }, { status: 404 });
  if (!semester) return NextResponse.json({ message: 'Semester not found' }, { status: 404 });

  const dist = resolveCmrDistribution({
    courseCode: String(course.courseCode ?? ''),
    courseName: String(course.courseName ?? ''),
    meetingType,
    totalWeeklyPeriods,
    weeklySessionFrequency,
    periodsPerSession,
  });
  if (!dist.ok) {
    return NextResponse.json({ message: dist.message }, { status: 400 });
  }

  const nowIso = new Date().toISOString();
  const doc: V2CourseMeetingRequirement = {
    _id: `v2cmr-${crypto.randomUUID()}`,
    courseId,
    courseCode: String(course.courseCode ?? ''),
    courseName: String(course.courseName ?? ''),
    semesterId,
    semesterNo: Number(semester.semesterNo ?? course.semesterNo ?? 0),
    sectionId,
    sectionName: section ? String(section.sectionName ?? '') : null,
    meetingType,
    totalWeeklyPeriods,
    weeklySessionFrequency: weeklySessionFrequency ?? dist.effectiveSessionsPerWeek,
    periodsPerSession,
    resolvedDistribution: dist.distribution,
    distributionSource: dist.distributionSource,
    combinedEligible: meetingType === 'LECTURE' ? requestedCombinedEligible : false,
    roomTypeRequirement: defaultRoomTypeForMeetingType(meetingType),
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const issues = validateCmrRecord(doc);
  if (issues.length > 0) {
    return NextResponse.json({ message: issues[0].message, issues }, { status: 400 });
  }

  const col = v2Collection<V2CourseMeetingRequirement>(V2_COL.cmr);
  const existing = await col.findOne({ semesterId, courseId, sectionId, meetingType });
  if (existing) {
    await col.updateOne(
      { _id: existing._id },
      {
        $set: {
          totalWeeklyPeriods: doc.totalWeeklyPeriods,
          weeklySessionFrequency: doc.weeklySessionFrequency,
          periodsPerSession: doc.periodsPerSession,
          resolvedDistribution: doc.resolvedDistribution,
          distributionSource: doc.distributionSource,
          combinedEligible: doc.combinedEligible,
          roomTypeRequirement: doc.roomTypeRequirement,
          updatedAt: nowIso,
        },
      },
    );
    return NextResponse.json({ ...existing, ...doc, _id: existing._id, createdAt: existing.createdAt });
  }

  await col.insertOne(doc);
  return NextResponse.json(doc, { status: 201 });
}
