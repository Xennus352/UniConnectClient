import 'server-only';
import { NextResponse } from 'next/server';
import type { Document } from 'mongodb';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, getDb } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';
import { loadSlotTimes, scheduleToDto, type ClassScheduleRow } from '@/lib/timetable';
import type { ScheduleResponse } from '@/components/shared/api';
import { withGenerationMutation } from '@/lib/generation/mutation-lease';
import { isActiveAttemptRow } from '@/lib/generation/read-scope';
import { writeScheduleAudit } from '@/lib/generation/schedule-audit';
import { emitTimetableEvent } from '@/lib/timetable-realtime';
import { reserveMutation, finalizeMutation } from '@/lib/generation/idempotency';

type Ctx = { params: Promise<{ scheduleId: string }> };

interface GenerationRow {
  _id: string;
  status: string;
  generationAttemptId?: string | null;
  draftRevision?: number | null;
  termId?: string | null;
}

/** ScheduleResponse of one schedule. */
export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { scheduleId } = await params;
  const schedule = await collection<ClassScheduleRow>(COL.classSchedules).findOne({
    _id: scheduleId,
  });
  if (!schedule) return notFound('Class schedule not found');
  return NextResponse.json<ScheduleResponse>(scheduleToDto(schedule, await loadSlotTimes()));
}

/**
 * Permanently remove a schedule from a draft generation. HOD (or admin) only,
 * and refused for a PUBLISHED timetable.
 *
 * The row must belong to the generation's current attempt. Deleting marks the
 * draft as manually edited and bumps `draftRevision`, which invalidates any
 * publish that already validated the previous revision.
 */
export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { scheduleId } = await params;

  // ---- Idempotency reservation FIRST (before any row lookup) ----------------
  // DELETE retries must be detectable even after the row is gone, so the key
  // scope cannot depend on a generation resolved from the row. It is scoped to
  // (actor, operation, key) with payload {scheduleId}; a different scheduleId
  // under the same key is IDEMPOTENCY_KEY_REUSED, the same scheduleId replays.
  const IDEMPOTENCY_SCOPE = 'DELETE';
  const idemKey = _request.headers.get('Idempotency-Key');
  const idemPayload = { action: 'DELETE', scheduleId } as Record<string, unknown>;
  const reservation = await reserveMutation({
    db: getDb(),
    actorUserId: identity.userId,
    generationId: IDEMPOTENCY_SCOPE,
    operation: 'DELETE',
    key: idemKey,
    payload: idemPayload,
  });
  if (reservation.kind === 'replay') {
    const stored = reservation.value as ({ ok?: boolean; id?: string; message?: string } | null);
    if (stored?.ok === true) return new NextResponse(null, { status: 204 });
    return NextResponse.json(stored ?? { message: 'The delete is no longer valid' }, { status: 409 });
  }
  if (reservation.kind === 'key_reused') {
    return NextResponse.json(
      { message: 'Idempotency key was already used with a different request' },
      { status: 409 },
    );
  }
  if (reservation.kind === 'inflight') {
    return NextResponse.json(
      { message: 'The same request is already in flight' },
      { status: 409 },
    );
  }

  const schedules = collection<ClassScheduleRow>(COL.classSchedules);
  const schedule = await schedules.findOne({ _id: scheduleId });
  if (!schedule) {
    const body = { message: 'Class schedule not found' };
    await finalizeMutation(
      { db: getDb(), actorUserId: identity.userId, generationId: IDEMPOTENCY_SCOPE, operation: 'DELETE', key: idemKey },
      { outcome: 'failed', result: body, reason: 'not_found' }
    ).catch(() => undefined);
    return notFound(body.message);
  }

  const generations = collection<GenerationRow & Document>(COL.generationSessions);
  const generation = await generations.findOne({ _id: schedule.generationId });
  // PUBLISHED generations are editable in place (changes live for every
  // viewer); COMPLETED drafts are the normal case.
  if (!generation || (generation.status !== 'COMPLETED' && generation.status !== 'PUBLISHED')) {
    const body = {
      message: `Schedules can only be edited on a COMPLETED draft or the published timetable (current status: ${generation?.status ?? 'missing'})`,
    };
    await finalizeMutation(
      { db: getDb(), actorUserId: identity.userId, generationId: IDEMPOTENCY_SCOPE, operation: 'DELETE', key: idemKey },
      { outcome: 'failed', result: body, reason: 'not_editable' }
    ).catch(() => undefined);
    return NextResponse.json(body, { status: 409 });
  }
  if (!isActiveAttemptRow(schedule, generation)) {
    const body = { message: 'This schedule belongs to a stale generation attempt and cannot be edited' };
    await finalizeMutation(
      { db: getDb(), actorUserId: identity.userId, generationId: IDEMPOTENCY_SCOPE, operation: 'DELETE', key: idemKey },
      { outcome: 'failed', result: body, reason: 'stale' }
    ).catch(() => undefined);
    return NextResponse.json(body, { status: 409 });
  }

  const guard = await requireHodOrAdmin(identity);
  if (!guard.ok) {
    const body = { message: guard.message };
    await finalizeMutation(
      { db: getDb(), actorUserId: identity.userId, generationId: IDEMPOTENCY_SCOPE, operation: 'DELETE', key: idemKey },
      { outcome: 'failed', result: body, reason: 'forbidden' }
    ).catch(() => undefined);
    return NextResponse.json(body, { status: 403 });
  }

  const mutation = await withGenerationMutation(
    getDb(),
    { generationId: schedule.generationId, kind: 'EDIT', reentrantOwner: identity.userId },
    async (lease) => {
      const current = await schedules.findOne({ _id: scheduleId });
      if (!current) return { kind: 'missing' as const };
      if (!isActiveAttemptRow(current, lease.generation)) {
        return { kind: 'stale' as const };
      }
      if (!(await lease.assertOwned())) {
        throw new Error('generation_mutation_fence_lost');
      }
      const deletedRow = await schedules.deleteOne({
        _id: scheduleId,
        generationId: schedule.generationId,
      });
      if (deletedRow.deletedCount !== 1) return { kind: 'missing' as const };

      // Mandatory success audit inside the fence: failure fails the delete.
      await writeScheduleAudit(getDb(), {
        generationId: schedule.generationId,
        termId: (lease.generation as GenerationRow & Document).termId ?? null,
        generationAttemptId: lease.generation?.generationAttemptId ?? null,
        actorUserId: identity.userId,
        actorName: identity.name ?? null,
        actorRole: identity.role,
        operation: 'DELETE',
        affectedScheduleIds: [scheduleId],
        before: current,
        after: null,
        force: false,
        outcome: 'SUCCESS',
      });
      return { kind: 'ok' as const };
    },
    async (lease) => {
      // Re-insert the exact pre-delete row only while the lease is still ours.
      // Never re-insert into a published timetable after losing the fence — a
      // new owner may have replaced the row.
      const owned = await lease.assertOwned().catch(() => false);
      if (!owned) return;
      await schedules.updateOne(
        { _id: scheduleId },
        { $setOnInsert: schedule },
        { upsert: true },
      );
    },
  );

  if (!mutation.ok) {
    const body = {
      message:
        mutation.reason === 'fence_lost' || mutation.reason === 'locked'
          ? 'The timetable is being changed by another operation; retry'
          : `Schedules can only be edited on a COMPLETED draft (current status: ${mutation.currentStatus ?? 'unknown'})`,
    };
    await finalizeMutation(
      { db: getDb(), actorUserId: identity.userId, generationId: IDEMPOTENCY_SCOPE, operation: 'DELETE', key: idemKey },
      { outcome: 'failed', result: body, reason: mutation.reason ?? 'locked' }
    ).catch(() => undefined);
    return NextResponse.json(body, { status: 409 });
  }
  if (mutation.value.kind === 'missing' || mutation.value.kind === 'stale') {
    const reason = mutation.value.kind;
    if (reason === 'stale') {
      const body = { message: 'This schedule belongs to a stale generation attempt and cannot be edited' };
      await finalizeMutation(
        { db: getDb(), actorUserId: identity.userId, generationId: IDEMPOTENCY_SCOPE, operation: 'DELETE', key: idemKey },
        { outcome: 'failed', result: body, reason }
      ).catch(() => undefined);
      return NextResponse.json(body, { status: 409 });
    }
    const body = { message: 'Class schedule not found' };
    await finalizeMutation(
      { db: getDb(), actorUserId: identity.userId, generationId: IDEMPOTENCY_SCOPE, operation: 'DELETE', key: idemKey },
      { outcome: 'failed', result: body, reason }
    ).catch(() => undefined);
    return notFound(body.message);
  }

  emitTimetableEvent({
    type: 'SCHEDULE_DELETED',
    generationId: schedule.generationId,
    scheduleId,
    staffId: identity.userId,
    actorRole: identity.role,
    actorName: identity.name ?? null,
  });
  await finalizeMutation(
    { db: getDb(), actorUserId: identity.userId, generationId: IDEMPOTENCY_SCOPE, operation: 'DELETE', key: idemKey },
    { outcome: 'completed', result: { ok: true, id: scheduleId } }
  ).catch(() => undefined);
  return new NextResponse(null, { status: 204 });
}
