import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, getDb, newId } from '@/lib/mongo';
import { unauth, badRequest, notFound } from '@/lib/route-helpers';
import { currentHod, loadJoinContext, requireHodOrAdmin } from '@/lib/curriculum';
import {
  findScheduleConflicts,
  loadSlotTimes,
  scheduleToDto,
  type ClassScheduleRow,
  type SlotTimes,
} from '@/lib/timetable';
import { withGenerationMutation } from '@/lib/generation/mutation-lease';
import { readableScheduleClauses, scheduleFilterForGeneration } from '@/lib/generation/read-scope';
import { writeScheduleAudit } from '@/lib/generation/schedule-audit';
import { emitTimetableEvent } from '@/lib/timetable-realtime';
import {
  reserveMutation,
  finalizeMutation,
} from '@/lib/generation/idempotency';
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
  generationAttemptId?: string | null;
  republishPreviousAttemptId?: string | null;
  persistenceStatus?: string | null;
  draftRevision?: number | null;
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
  const and: Record<string, unknown>[] = [];
  if (!privileged) {
    // Non-privileged callers (students, plain lecturers) may only ever see the
    // PUBLISHED timetable (or the live re-solve attempt) of the latest published
    // generation per term — regardless of which query params they sent. This
    // closes the unscoped `find({})` path that leaked drafts and stale attempts.
    const pubQuery = {
      $or: [
        { status: 'PUBLISHED' },
        { status: 'GENERATING', republishPreviousAttemptId: { $type: 'string' as const } },
      ],
    };
    let publisheds: GenerationRow[] = [];
    if (termId) {
      const published = await collection<GenerationRow>(COL.generationSessions).findOne(
        { termId, ...pubQuery },
        { sort: { createdAt: -1 } }
      );
      if (published) publisheds = [published];
    } else {
      const all = await collection<GenerationRow>(COL.generationSessions)
        .find(pubQuery)
        .sort({ createdAt: -1 })
        .toArray();
      const seen = new Set<string>();
      for (const p of all) {
        if (!seen.has(p.termId)) {
          seen.add(p.termId);
          publisheds.push(p);
        }
      }
    }
    if (publisheds.length === 0) return NextResponse.json([]);
    const clauses = readableScheduleClauses(publisheds);
    and.push(clauses.length === 1 ? clauses[0] : { $or: clauses });
    and.push({ scheduleStatus: { $ne: 'CANCELLED' } });
  } else if (termId) {
    const generations = await collection<GenerationRow>(COL.generationSessions)
      .find({ termId })
      .toArray();
    if (generations.length === 0) return NextResponse.json([]);
    const clauses = readableScheduleClauses(generations);
    and.push(clauses.length === 1 ? clauses[0] : { $or: clauses });
  }
  if (sectionId) {
    and.push({ $or: [{ sectionIds: sectionId }, { sectionId }] });
  } else if (staffId) {
    and.push({ $or: [{ staffIds: staffId }, { staffId }] });
  } else if (dayOfWeek) {
    const day = Number(dayOfWeek);
    if (!Number.isInteger(day)) return badRequest('dayOfWeek must be a number');
    and.push({ dayOfWeek: day });
  }
  if (and.length > 0) filter.$and = and;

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
  // PUBLISHED generations are editable in place (changes are live for every
  // viewer); COMPLETED drafts are the normal case.
  if (generation.status !== 'COMPLETED' && generation.status !== 'PUBLISHED') {
    return NextResponse.json(
      { message: `Schedules can only be edited on a COMPLETED draft or the published timetable (current status: ${generation.status})` },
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
      // Combined groups store member assignment ids (or, in older rows, member
      // objects). Resolve them to assignments so section/staff ids are real.
      const group = await collection<{
        _id: string;
        termId: string;
        courseId: string;
        members?: (string | { assignmentId?: string; _id?: string; sectionId?: string; staffId?: string })[];
      }>(COL.teachingAssignmentGroups).findOne({ _id: teachingGroupId! });
      if (!group) return notFound('Teaching group not found');
      if (group.termId !== generation.termId) {
        return badRequest("Teaching group does not belong to this generation's term");
      }
      const rawMembers = group.members ?? [];
      if (rawMembers.length === 0) return badRequest('Teaching group has no member assignments');

      const inline = rawMembers.filter(
        (m): m is { sectionId: string; staffId: string } =>
          typeof m === 'object' && !!m && !!m.sectionId && !!m.staffId,
      );
      const memberIds = rawMembers
        .map((m) => (typeof m === 'string' ? m : m.assignmentId ?? m._id))
        .filter((id): id is string => typeof id === 'string' && !!id);

      const memberAssignments = memberIds.length
        ? await collection<{ _id: string; sectionId: string; staffId: string }>(
            COL.teachingAssignments
          )
            .find({ _id: { $in: memberIds } })
            .toArray()
        : [];
      const resolvedSections = [
        ...memberAssignments.map((m) => m.sectionId),
        ...inline.map((m) => m.sectionId),
      ];
      const resolvedStaff = [
        ...memberAssignments.map((m) => m.staffId),
        ...inline.map((m) => m.staffId),
      ];
      if (resolvedSections.length === 0 || resolvedStaff.length === 0) {
        return badRequest('Teaching group members could not be resolved');
      }
      courseId = group.courseId;
      sectionIds = [...new Set(resolvedSections)];
      staffIds = [...new Set(resolvedStaff)];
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

  const docId = newId();
  let inserted: ClassScheduleRow | null = null;

  // ---- Idempotency reservation BEFORE the mutation lease -------------------
  // A replayed key with the same payload returns the stored outcome; a reused
  // key with a different payload is rejected; an inflight key blocks duplicates.
  const idemKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey : request.headers.get('Idempotency-Key');
  const idemPayload = {
    generationId,
    dayOfWeek,
    scheduleType,
    meetingType: typeof meetingType === 'string' ? meetingType : null,
    startSlotId,
    endSlotId,
    teachingAssignmentId: teachingAssignmentId ?? null,
    teachingGroupId: teachingGroupId ?? null,
    roomId,
    roomNumber,
    building,
    sections,
    sectionIds,
    staffIds,
    semesterNo: course?.semesterNo ?? null,
  } as Record<string, unknown>;
  const reservation = await reserveMutation({
    db: getDb(),
    actorUserId: identity.userId,
    generationId,
    operation: 'CREATE',
    key: idemKey,
    payload: idemPayload,
  });
  if (reservation.kind === 'replay') {
    const stored = reservation.value as ScheduleResponse | null;
    if (stored) return NextResponse.json(stored, { status: 200 });
    // Stored body missing — fall through to a fresh attempt so the caller isn't stuck.
  }
  if (reservation.kind === 'key_reused') {
    return NextResponse.json(
      { message: 'Idempotency key was already used with a different request', conflicts: ['Idempotency key reuse'] },
      { status: 409 }
    );
  }
  if (reservation.kind === 'inflight') {
    return NextResponse.json(
      { message: 'The same request is already in flight', conflicts: ['Request already in flight'] },
      { status: 409 }
    );
  }

  const mutation = await withGenerationMutation(
    getDb(),
    { generationId, kind: 'EDIT', reentrantOwner: identity.userId },
    async (lease) => {
      const lockedGeneration = lease.generation;
      const doc: ClassScheduleRow = {
        _id: docId,
        generationId,
        generationAttemptId: lockedGeneration.generationAttemptId ?? null,
        termId: lockedGeneration.termId,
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
        manualMutationFence: lease.fence,
      };

      // Re-check conflicts inside the lease. After this point no other edit or
      // publish can acquire the generation until we release it.
      const others = await collection<ClassScheduleRow>(COL.classSchedules)
        .find(scheduleFilterForGeneration(lockedGeneration))
        .toArray();
      const conflicts = findScheduleConflicts(doc, others, slots as SlotTimes);
      if (conflicts.length > 0) {
        return { kind: 'conflict' as const, message: conflicts[0], conflicts };
      }

      if (!(await lease.assertOwned())) {
        throw new Error('generation_mutation_fence_lost');
      }
      await collection<ClassScheduleRow>(COL.classSchedules).insertOne(doc);
      inserted = doc;

      // Mandatory success audit inside the fence; a failure here rolls the row back.
      await writeScheduleAudit(getDb(), {
        generationId,
        termId: lockedGeneration.termId ?? null,
        generationAttemptId: lockedGeneration.generationAttemptId ?? null,
        actorUserId: identity.userId,
        actorName: identity.name ?? null,
        actorRole: identity.role,
        operation: 'CREATE',
        affectedScheduleIds: [docId],
        before: null,
        after: doc,
        force: false,
        outcome: 'SUCCESS',
      });
      return { kind: 'ok' as const };
    },
    async (lease) => {
      // Compensate only while the lease is still ours (the fence may have been
      // lost after insert). Never remove a row when ownership is gone — a new
      // publisher may already depend on it.
      const owned = await lease.assertOwned().catch(() => false);
      if (!owned) return;
      await collection<ClassScheduleRow>(COL.classSchedules).deleteOne({
        _id: docId,
        manualMutationFence: lease.fence,
      });
    },
  );

  if (!mutation.ok) {
    const body = {
      message:
        mutation.reason === 'fence_lost' || mutation.reason === 'locked'
          ? 'The timetable is being changed by another operation; retry'
          : mutation.reason === 'not_editable' || mutation.reason === 'status'
            ? `Schedules can only be edited on a COMPLETED draft (current status: ${mutation.currentStatus ?? 'unknown'})`
            : 'The timetable is no longer an editable draft',
    };
    await finalizeMutation(
      { db: getDb(), actorUserId: identity.userId, generationId, operation: 'CREATE', key: idemKey },
      { outcome: 'failed', result: body, reason: mutation.reason ?? 'locked' }
    ).catch(() => undefined);
    if (mutation.reason === 'not_found') return notFound('Generation session not found');
    return NextResponse.json(body, { status: 409 });
  }

  if (mutation.value.kind === 'conflict') {
    const body = {
      message: mutation.value.message,
      conflicts: mutation.value.conflicts,
    };
    await finalizeMutation(
      { db: getDb(), actorUserId: identity.userId, generationId, operation: 'CREATE', key: idemKey },
      { outcome: 'failed', result: body, reason: 'conflict' }
    ).catch(() => undefined);
    return NextResponse.json(body, { status: 409 });
  }
  if (!inserted) {
    const body = { message: 'Schedule was not persisted' };
    await finalizeMutation(
      { db: getDb(), actorUserId: identity.userId, generationId, operation: 'CREATE', key: idemKey },
      { outcome: 'failed', result: body, reason: 'not_persisted' }
    ).catch(() => undefined);
    return NextResponse.json(body, { status: 409 });
  }

  emitTimetableEvent({
    type: 'SCHEDULE_CREATED',
    generationId,
    scheduleId: docId,
    staffId: identity.userId,
    actorRole: identity.role,
    actorName: identity.name ?? null,
  });
  const dto = scheduleToDto(inserted, slots);
  await finalizeMutation(
    { db: getDb(), actorUserId: identity.userId, generationId, operation: 'CREATE', key: idemKey },
    { outcome: 'completed', result: dto }
  ).catch(() => undefined);
  return NextResponse.json(dto, { status: 201 });
}
