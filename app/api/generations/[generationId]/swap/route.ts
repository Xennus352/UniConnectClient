import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { getDb } from '@/lib/mongo';
import { unauth, badRequest, notFound } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';
import { loadSlotTimes, scheduleToDto } from '@/lib/timetable';
import { swapSchedules, type ActorContext } from '@/lib/generation/swap-service';
import { emitTimetableEvent } from '@/lib/timetable-realtime';

type Ctx = { params: Promise<{ generationId: string }> };

interface SwapBody {
  scheduleId?: string | null;
  targetDay?: number | null;
  targetPeriod?: number | null;
  targetScheduleId?: string | null;
  force?: boolean;
  /** Required when force=true — recorded in the audit log. */
  forceReason?: string | null;
  /** Cell-mode fields: the grabbed cell (client sends them when dragMode is 'single'). */
  sourceDay?: number | null;
  sourcePeriod?: number | null;
  correlationId?: string | null;
  /** Optional idempotency key (or the `Idempotency-Key` header). */
  idempotencyKey?: string | null;
}

/**
 * POST /api/generations/[id]/swap — move a schedule or swap two sessions
 * inside a COMPLETED draft or the published timetable. HOD (or admin, as a
 * system tester) only; the mutation runs under the generation's EDIT lease.
 *
 * No change to System Admin authorization: admins may operate on drafts and
 * on the published timetable. A force override requires a written reason.
 *
 * Response contract for the workspace client:
 *   200 { swapped, conflicts, schedules } — conflicts non-empty means the
 *   mutation was refused so the client can show the reasons. Hard conflicts
 *   (lecturer clash, RULE 13, elective, section, geometry) can never be
 *   bypassed by force.
 */
export async function POST(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { generationId } = await params;
  const guard = await requireHodOrAdmin(identity);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  const body = (await request.json().catch(() => null)) as SwapBody | null;
  const scheduleId = typeof body?.scheduleId === 'string' ? body.scheduleId : '';
  const targetDay = typeof body?.targetDay === 'number' ? body.targetDay : NaN;
  const targetPeriod = typeof body?.targetPeriod === 'number' ? body.targetPeriod : NaN;
  if (!scheduleId) return badRequest('scheduleId is required');
  if (!Number.isInteger(targetDay) || !Number.isInteger(targetPeriod)) {
    return badRequest('targetDay and targetPeriod must be integers');
  }

  const slots = await loadSlotTimes();
  const actor: ActorContext = {
    actorUserId: identity.userId,
    actorName: identity.name ?? null,
    actorRole: identity.role,
    correlationId: typeof body?.correlationId === 'string' && body.correlationId.length > 0 ? body.correlationId : crypto.randomUUID(),
  };

  const idemKey =
    typeof body?.idempotencyKey === 'string'
      ? body.idempotencyKey
      : request.headers.get('Idempotency-Key');

  const result = await swapSchedules({
    db: getDb(),
    generationId,
    scheduleId,
    targetDay,
    targetPeriod,
    targetScheduleId: typeof body?.targetScheduleId === 'string' ? body.targetScheduleId : null,
    force: body?.force === true,
    forceReason: body?.forceReason,
    sourceDay: typeof body?.sourceDay === 'number' ? body.sourceDay : null,
    sourcePeriod: typeof body?.sourcePeriod === 'number' ? body.sourcePeriod : null,
    idempotencyKey: idemKey,
    mode: 'swap',
    slots,
    actor,
  });

  if (!result.ok) {
    if (result.reason === 'not_found') return notFound(result.conflicts[0]?.message ?? 'Generation not found');
    if (result.reason === 'locked' || result.reason === 'fence_lost' || result.reason === 'audit') {
      const message = result.conflicts[0]?.message ?? 'The timetable is being changed by another operation; retry';
      const status = result.reason === 'audit' ? 500 : 409;
      return NextResponse.json({ message }, { status });
    }
    if (result.reason === 'idempotency_key_reused' || result.reason === 'idempotency_inflight') {
      const message = result.conflicts[0]?.message ?? (result.reason === 'idempotency_key_reused'
        ? 'Idempotency key was already used with a different request'
        : 'The same request is already in flight');
      return NextResponse.json({ message }, { status: 409 });
    }
    // Hard conflicts are unrecoverable even with force — serialize them as plain
    // messages for the client toast (client never gets objects it would print as
    // "[object Object]").
    if (result.conflicts.some((c) => c.severity === 'HARD')) {
      return NextResponse.json(
        { message: result.conflicts[0]?.message ?? 'The change conflicts with the timetable', conflicts: result.conflicts.map((c) => c.message) },
        { status: 409 },
      );
    }
    return NextResponse.json({ swapped: false, conflicts: result.conflicts.map((c) => c.message), schedules: [] });
  }

  // See swap-cell for why the row cast is intentional.
  const rows = result.rows.map((r) => scheduleToDto(r as never, slots));
  emitTimetableEvent({
    type: 'SCHEDULE_UPDATED',
    generationId,
    scheduleIds: rows.map((r) => r.scheduleId),
    staffId: identity.userId,
    actorRole: identity.role,
    actorName: identity.name ?? null,
    operation: 'SWAP',
  });
  return NextResponse.json({ swapped: result.swapped, conflicts: [], schedules: rows });
}
