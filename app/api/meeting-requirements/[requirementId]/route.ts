import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, badRequest, notFound } from '@/lib/route-helpers';
import {
  parseMeetingRequirement,
  requirementToDto,
  overBudgetMessage,
  totalWeeklyPeriods,
  MAX_WEEKLY_PERIODS,
  findCourse,
  requireHodOrAdmin,
  type MeetingRequirementRow,
} from '@/lib/curriculum';
import type { MeetingRequirementResponse } from '@/components/shared/api';

type Ctx = { params: Promise<{ requirementId: string }> };

/** Update a meeting component. HOD of the course's unit (or admin) only. */
export async function PUT(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { requirementId } = await params;
  const requirements = collection<MeetingRequirementRow>(COL.courseMeetingRequirements);
  const existing = await requirements.findOne({ _id: requirementId });
  if (!existing) return notFound('Meeting requirement not found');

  const parsed = parseMeetingRequirement(await request.json().catch(() => null));
  if (!parsed.ok) return badRequest(parsed.message);

  const course = await findCourse(existing.courseId);
  if (!course) return notFound('Course not found');

  const guard = await requireHodOrAdmin(identity, course.unitId);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  // A course may hold at most one requirement per meeting type.
  if (parsed.value.meetingType !== existing.meetingType) {
    const clash = await requirements.findOne({
      _id: { $ne: requirementId },
      courseId: existing.courseId,
      meetingType: parsed.value.meetingType,
    });
    if (clash) {
      return NextResponse.json(
        { message: `Course ${course.courseCode} already has a ${parsed.value.meetingType} requirement` },
        { status: 409 }
      );
    }
  }

  const added = parsed.value.sessionsPerWeek * parsed.value.periodsPerSession;
  const others = await totalWeeklyPeriods(existing.courseId, requirementId);
  if (others + added > MAX_WEEKLY_PERIODS) {
    return NextResponse.json({ message: overBudgetMessage(course.courseCode) }, { status: 400 });
  }

  const update = {
    meetingType: parsed.value.meetingType,
    sessionsPerWeek: parsed.value.sessionsPerWeek,
    periodsPerSession: parsed.value.periodsPerSession,
  };
  await requirements.updateOne({ _id: requirementId }, { $set: update });
  return NextResponse.json<MeetingRequirementResponse>(
    requirementToDto({ ...existing, ...update }, course.courseCode)
  );
}

/** Remove a meeting component. HOD of the course's unit (or admin) only. */
export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { requirementId } = await params;
  const requirements = collection<MeetingRequirementRow>(COL.courseMeetingRequirements);
  const existing = await requirements.findOne({ _id: requirementId });
  if (!existing) return notFound('Meeting requirement not found');

  const course = await findCourse(existing.courseId);
  const guard = await requireHodOrAdmin(identity, course?.unitId ?? null);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  await requirements.deleteOne({ _id: requirementId });
  return new NextResponse(null, { status: 204 });
}
