import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, badRequest } from '@/lib/route-helpers';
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

/** MeetingRequirementResponse[] — optional filters: unitId, semesterId. */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const params = new URL(request.url).searchParams;
  const unitId = params.get('unitId');
  const semesterId = params.get('semesterId');

  const filter: Record<string, unknown> = {};
  if (unitId || semesterId) {
    const courseFilter: Record<string, unknown> = {};
    if (unitId) courseFilter.unitId = unitId;
    if (semesterId) courseFilter.semesterId = semesterId;
    const courseIds = await collection<{ _id: string }>(COL.courses)
      .find(courseFilter, { projection: { _id: 1 } })
      .toArray();
    filter.courseId = { $in: courseIds.map((c) => c._id) };
  }

  const rows = await collection<MeetingRequirementRow>(COL.courseMeetingRequirements)
    .find(filter)
    .sort({ courseCode: 1, meetingType: 1 })
    .toArray();
  const out: MeetingRequirementResponse[] = rows.map((r) => requirementToDto(r));
  return NextResponse.json(out);
}

/** Add a meeting component to a course. HOD of the course's unit (or admin) only. */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const courseId = typeof body?.courseId === 'string' ? body.courseId : '';
  if (!courseId) return badRequest('courseId is required');

  const parsed = parseMeetingRequirement(body);
  if (!parsed.ok) return badRequest(parsed.message);

  const course = await findCourse(courseId);
  if (!course) return badRequest('Course not found');

  const guard = await requireHodOrAdmin(identity, course.unitId);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  const requirements = collection<MeetingRequirementRow>(COL.courseMeetingRequirements);
  const existing = await requirements.findOne({ courseId, meetingType: parsed.value.meetingType });
  if (existing) {
    return NextResponse.json(
      { message: `Course ${course.courseCode} already has a ${parsed.value.meetingType} requirement` },
      { status: 409 }
    );
  }

  const added = parsed.value.sessionsPerWeek * parsed.value.periodsPerSession;
  const current = await totalWeeklyPeriods(courseId);
  if (current + added > MAX_WEEKLY_PERIODS) {
    return NextResponse.json({ message: overBudgetMessage(course.courseCode) }, { status: 400 });
  }

  const doc: MeetingRequirementRow = {
    // Deterministic id (`cmr-<courseCode>-<type>`) matching the seed.
    _id: `cmr-${course.courseCode}-${parsed.value.meetingType}`,
    courseId,
    courseCode: course.courseCode,
    meetingType: parsed.value.meetingType,
    sessionsPerWeek: parsed.value.sessionsPerWeek,
    periodsPerSession: parsed.value.periodsPerSession,
  };
  await requirements.insertOne(doc);
  return NextResponse.json<MeetingRequirementResponse>(requirementToDto(doc), { status: 201 });
}
