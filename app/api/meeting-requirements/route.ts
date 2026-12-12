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
import { nextCmrId, isDuplicateKeyError, serialiseCourseWrites } from '@/lib/cmr-id';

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

  return await serialiseCourseWrites(courseId, async () => {
    const requirements = collection<MeetingRequirementRow>(COL.courseMeetingRequirements);

  const added = parsed.value.sessionsPerWeek * parsed.value.periodsPerSession;
  // ID safety: MongoDB applies a primary-key uniqueness constraint to `_id`.
  // A naive read-then-insert sequence can give two concurrent requests the same
  // candidate. We therefore insert with the first free ordinal and retry when
  // the unique `_id` index rejects the insert (error code 11000). The next
  // retry re-reads the rows already allocated. The weekly-period budget below is
  // re-evaluated on every retry.
  //
  // Note: the budget check itself is read-then-check; the current MongoDB
  // connection shape does not provide a transactional update that is guaranteed
  // to be available, so simultaneous writes are not serialised. Deployments that
  // require strict four-period atomicity must run these operations in a session
  // transaction or serialize them outside of this route.
  let doc: MeetingRequirementRow | null = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    const currentTotal = await totalWeeklyPeriods(courseId);
    if (currentTotal + added > MAX_WEEKLY_PERIODS) {
      return NextResponse.json({ message: overBudgetMessage(course.courseCode) }, { status: 400 });
    }

    const usedIds = (
      await requirements
        .find({ courseCode: course.courseCode, meetingType: parsed.value.meetingType }, { projection: { _id: 1 } })
        .toArray()
    ).map((row) => String(row._id));
    const candidateId = nextCmrId(usedIds, course.courseCode, parsed.value.meetingType);

    doc = {
      _id: candidateId,
      courseId,
      courseCode: course.courseCode,
      meetingType: parsed.value.meetingType,
      sessionsPerWeek: parsed.value.sessionsPerWeek,
      periodsPerSession: parsed.value.periodsPerSession,
    };

    try {
      await requirements.insertOne(doc);
      break;
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      // Another request allocated the same ordinal first. Re-read and retry.
      doc = null;
    }
  }

  if (!doc) {
    return NextResponse.json({ message: 'Unable to allocate a meeting requirement ID' }, { status: 503 });
  }

  return NextResponse.json<MeetingRequirementResponse>(requirementToDto(doc), { status: 201 });
  });
}
