import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import {
  defaultRoomTypeForMeetingType,
  resolveCmrDistribution,
  validateCmrRecord,
} from '@/lib/timetable-v2/cmr-distribution';
import { ensureV2Indexes, v2Collection } from '@/lib/timetable-v2/db';
import {
  V2_COL,
  V2_MEETING_TYPES,
  type V2CourseMeetingRequirement,
  type V2MeetingType,
} from '@/lib/timetable-v2/types';

type Ctx = { params: Promise<{ id: string }> };

export async function PUT(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const { id } = await params;
  const col = v2Collection<V2CourseMeetingRequirement>(V2_COL.cmr);
  const existing = await col.findOne({ _id: id });
  if (!existing) return NextResponse.json({ message: 'V2 CMR not found' }, { status: 404 });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ message: 'Invalid JSON body' }, { status: 400 });

  const meetingType = (
    body.meetingType ? String(body.meetingType).trim().toUpperCase() : existing.meetingType
  ) as V2MeetingType;
  if (!V2_MEETING_TYPES.includes(meetingType)) {
    return NextResponse.json({ message: 'Invalid meetingType' }, { status: 400 });
  }
  const totalWeeklyPeriods =
    body.totalWeeklyPeriods !== undefined ? Number(body.totalWeeklyPeriods) : existing.totalWeeklyPeriods;
  const weeklySessionFrequency =
    body.weeklySessionFrequency !== undefined
      ? body.weeklySessionFrequency === null || body.weeklySessionFrequency === ''
        ? null
        : Number(body.weeklySessionFrequency)
      : existing.weeklySessionFrequency;
  const periodsPerSession =
    body.periodsPerSession !== undefined
      ? body.periodsPerSession === null || body.periodsPerSession === ''
        ? null
        : Number(body.periodsPerSession)
      : existing.periodsPerSession;
  const combinedEligible =
    body.combinedEligible !== undefined ? Boolean(body.combinedEligible) : existing.combinedEligible;

  if (meetingType !== 'LECTURE' && combinedEligible) {
    return NextResponse.json({ message: `Combined Class is only allowed for LECTURE` }, { status: 400 });
  }

  const dist = resolveCmrDistribution({
    courseCode: existing.courseCode,
    courseName: existing.courseName,
    meetingType,
    totalWeeklyPeriods,
    weeklySessionFrequency,
    periodsPerSession,
  });
  if (!dist.ok) return NextResponse.json({ message: dist.message }, { status: 400 });

  const updated: V2CourseMeetingRequirement = {
    ...existing,
    meetingType,
    totalWeeklyPeriods,
    weeklySessionFrequency: weeklySessionFrequency ?? dist.effectiveSessionsPerWeek,
    periodsPerSession,
    resolvedDistribution: dist.distribution,
    distributionSource: dist.distributionSource,
    combinedEligible: meetingType === 'LECTURE' ? combinedEligible : false,
    roomTypeRequirement: defaultRoomTypeForMeetingType(meetingType),
    updatedAt: new Date().toISOString(),
  };

  const issues = validateCmrRecord(updated);
  if (issues.length > 0) return NextResponse.json({ message: issues[0].message, issues }, { status: 400 });

  await col.updateOne({ _id: id }, { $set: updated });
  return NextResponse.json(updated);
}

export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const { id } = await params;
  const res = await v2Collection<V2CourseMeetingRequirement>(V2_COL.cmr).deleteOne({ _id: id });
  if (res.deletedCount === 0) return NextResponse.json({ message: 'V2 CMR not found' }, { status: 404 });
  return new NextResponse(null, { status: 204 });
}
