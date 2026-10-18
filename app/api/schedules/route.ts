import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, newId } from '@/lib/mongo';
import { unauth, badRequest, notFound } from '@/lib/route-helpers';
import { currentHod, loadJoinContext, requireHodOrAdmin } from '@/lib/curriculum';
import {
  findScheduleConflicts,
  loadSlotTimes,
  scheduleToDto,
  type ClassScheduleRow,
  type SlotTimes,
} from '@/lib/timetable';
import type {
  Building,
  MeetingType,
  RoomType,
  ScheduleResponse,
  ScheduleStatus,
  ScheduleType,
} from '@/components/shared/api';

const SCHEDULE_TYPES = new Set<ScheduleType>(['COURSE', 'LMS', 'ASSIGNMENT', 'BREAK']);
const SCHEDULE_STATUSES = new Set<ScheduleStatus>(['PENDING', 'CONFIRMED', 'CANCELLED']);

interface GenerationRow {
  _id: string;
  termId: string;
  status: string;
}

interface RoomRow {
  _id: string;
  roomNumber: string;
  roomType: RoomType;
  building: Building;
  isActive?: boolean;
}

/**
 * ScheduleResponse[] — filters: termId, sectionId, staffId, dayOfWeek.
 *
 * Non-privileged callers only see the term's PUBLISHED generation (drafts stay
 * HOD-only), matching the old `getAll` rule.
 */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const params = new URL(request.url).searchParams;
  const termId = params.get('termId');
  const sectionId = params.get('sectionId');
  const staffId = params.get('staffId');
  const dayOfWeek = params.get('dayOfWeek');
  const privileged = identity.role === 'admin' || (await currentHod(identity)) !== null;

  const filter: Record<string, unknown> = {};
  if (termId) {
    filter.termId = termId;
    if (!privileged) {
      const published = await collection<GenerationRow>(COL.generationSessions).findOne(
        { termId, status: 'PUBLISHED' },
        { sort: { createdAt: -1 } }
      );
      if (!published) return NextResponse.json([]);
      filter.generationId = published._id;
    }
  } else if (sectionId) {
    filter.$or = [{ sectionIds: sectionId }, { sectionId }];
  } else if (staffId) {
    filter.$or = [{ staffIds: staffId }, { staffId }];
  } else if (dayOfWeek) {
    const day = Number(dayOfWeek);
    if (!Number.isInteger(day)) return badRequest('dayOfWeek must be a number');
    filter.dayOfWeek = day;
  }

  const rows = await collection<ClassScheduleRow>(COL.classSchedules).find(filter).toArray();
  const slots = await loadSlotTimes();
  const out: ScheduleResponse[] = rows
    .map((row) => scheduleToDto(row, slots))
    .sort((a, b) => a.dayOfWeek - b.dayOfWeek || a.startPeriodNo - b.startPeriodNo);
  return NextResponse.json(out);
}

/**
 * Re-create a schedule in a draft generation (undo of a delete, or a manual
 * addition). HOD (or admin) only, and only while the generation is not
 * PUBLISHED. Port of `ClassScheduleService.create` / `apply`.
 */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return badRequest('Invalid request body');

  const generationId = typeof body.generationId === 'string' ? body.generationId : '';
  if (!generationId) return badRequest('generationId is required');

  // Authorize before revealing whether the generation exists (the Spring
  // service calls requireHod() first, then loads the generation).
  const guard = await requireHodOrAdmin(identity);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  const generation = await collection<GenerationRow>(COL.generationSessions).findOne({
    _id: generationId,
  });
  if (!generation) return notFound('Generation session not found');
  if (generation.status === 'PUBLISHED') {
    return NextResponse.json(
      { message: 'Cannot modify schedules of a published timetable' },
      { status: 409 }
    );
  }

  const scheduleType = body.scheduleType;
  if (typeof scheduleType !== 'string' || !SCHEDULE_TYPES.has(scheduleType as ScheduleType)) {
    return badRequest(`Unknown scheduleType: ${String(scheduleType)}`);
  }
  const typed = scheduleType as ScheduleType;

  const dayOfWeek = Number(body.dayOfWeek);
  if (!Number.isInteger(dayOfWeek) || dayOfWeek < 1 || dayOfWeek > 5) {
    return badRequest('Schedules may only be placed Monday-Friday (day 1-5)');
  }

  const startSlotId = typeof body.startSlotId === 'string' ? body.startSlotId : '';
  const endSlotId = typeof body.endSlotId === 'string' ? body.endSlotId : '';
  if (!startSlotId || !endSlotId) return badRequest('startSlotId and endSlotId are required');

  const slots = await loadSlotTimes();
  const startSlot = slots.get(startSlotId);
  const endSlot = slots.get(endSlotId);
  if (!startSlot) return notFound('Start time slot not found');
  if (!endSlot) return notFound('End time slot not found');
  if (startSlot.periodNo > endSlot.periodNo) {
    return badRequest('startSlot must not be after endSlot');
  }

  // COURSE needs exactly one owner (assignment xor group); others must have none.
  const teachingAssignmentId =
    typeof body.teachingAssignmentId === 'string' ? body.teachingAssignmentId : null;
  const teachingGroupId =
    typeof body.teachingGroupId === 'string' ? body.teachingGroupId : null;

  let courseId: string | null = null;
  let sectionIds: string[] = [];
  let staffIds: string[] = [];
  if (typed === 'COURSE') {
    const hasAssignment = teachingAssignmentId !== null;
    const hasGroup = teachingGroupId !== null;
    if (hasAssignment === hasGroup) {
      return badRequest('COURSE schedules require exactly one of teachingAssignmentId or teachingGroupId');
    }
    if (hasGroup) {
      const group = await collection<{ _id: string; termId: string; courseId: string; members?: { sectionId: string; staffId: string }[] }>(
        COL.teachingAssignmentGroups
      ).findOne({ _id: teachingGroupId! });
      if (!group) return notFound('Teaching group not found');
      if (group.termId !== generation.termId) {
        return badRequest("Teaching group does not belong to this generation's term");
      }
      if (!group.members?.length) return badRequest('Teaching group has no member assignments');
      courseId = group.courseId;
      sectionIds = group.members.map((m) => m.sectionId);
      staffIds = group.members.map((m) => m.staffId);
    } else {
      const assignment = await collection<{ _id: string; termId: string; courseId: string; staffId: string; sectionId: string }>(
        COL.teachingAssignments
      ).findOne({ _id: teachingAssignmentId! });
      if (!assignment) return notFound('Teaching assignment not found');
      if (assignment.termId !== generation.termId) {
        return badRequest("Teaching assignment does not belong to this generation's term");
      }
      courseId = assignment.courseId;
      sectionIds = [assignment.sectionId];
      staffIds = [assignment.staffId];
    }
  } else if (teachingAssignmentId !== null || teachingGroupId !== null) {
    return badRequest(
      `teachingAssignmentId/teachingGroupId must be null for ${typed} schedules`
    );
  }

  const meetingType =
    body.meetingType === 'LECTURE' || body.meetingType === 'LAB'
      ? (body.meetingType as MeetingType)
      : null;

  // Optional room. When a meeting type is known the room type must match
  // (LECTURE -> CLASS, LAB -> LAB) — docs/mongodb-schema.md §4 rule 1.
  let roomId: string | null = null;
  let roomNumber: string | null = null;
  let building: Building | null = null;
  if (typeof body.roomId === 'string' && body.roomId) {
    const room = await collection<RoomRow>(COL.rooms).findOne({ _id: body.roomId });
    if (!room) return notFound('Room not found');
    if (room.isActive === false) return badRequest(`Room ${room.roomNumber} is deactivated`);
    const expected: RoomType = meetingType === 'LAB' ? 'LAB' : 'CLASS';
    if (meetingType && room.roomType !== expected) {
      return badRequest(
        `Room ${room.roomNumber} is a ${room.roomType} room but this session needs a ${expected} room`
      );
    }
    roomId = room._id;
    roomNumber = room.roomNumber;
    building = room.building;
  }

  const ctx = await loadJoinContext({
    courseIds: [courseId ?? ''],
    staffIds,
    sectionIds,
    termIds: [generation.termId],
  });
  const course = courseId ? ctx.courses.get(courseId) : undefined;
  const sections = sectionIds
    .map((id) => ctx.sections.get(id)?.sectionName)
    .filter((v): v is string => !!v);
  const staffNames = staffIds
    .map((id) => ctx.staff.get(id)?.staffName)
    .filter((v): v is string => !!v);

  const rawStatus = body.scheduleStatus;
  const scheduleStatus: ScheduleStatus =
    typeof rawStatus === 'string' && SCHEDULE_STATUSES.has(rawStatus as ScheduleStatus)
      ? (rawStatus as ScheduleStatus)
      : 'PENDING';

  const doc: ClassScheduleRow = {
    _id: newId(),
    generationId,
    termId: generation.termId,
    teachingAssignmentId,
    teachingGroupId,
    dayOfWeek,
    startSlotId,
    endSlotId,
    startPeriodNo: startSlot.periodNo,
    endPeriodNo: endSlot.periodNo,
    scheduleStatus,
    scheduleType: typed,
    meetingType,
    roomId,
    roomNumber,
    building,
    courseCode: course?.courseCode ?? '',
    courseName: course?.courseName ?? '',
    sectionName: sections.join(', '),
    sectionIds,
    sections,
    staffName: staffNames.join(', '),
    staffIds,
    staffNames,
    semesterNo: course?.semesterNo ?? 0,
    createdAt: new Date(),
  };

  const others = await collection<ClassScheduleRow>(COL.classSchedules)
    .find({ generationId })
    .toArray();
  const conflicts = findScheduleConflicts(doc, others, slots as SlotTimes);
  if (conflicts.length > 0) {
    return NextResponse.json({ message: conflicts[0], conflicts }, { status: 409 });
  }

  await collection<ClassScheduleRow>(COL.classSchedules).insertOne(doc);
  return NextResponse.json<ScheduleResponse>(scheduleToDto(doc, slots), { status: 201 });
}
