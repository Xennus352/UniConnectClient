import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { unauth, badRequest } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';
import { emitTimetableEvent } from '@/lib/timetable-realtime';

type Ctx = { params: Promise<{ generationId: string }> };

const DRAG_EVENTS = {
  start: 'DRAG_STARTED',
  move: 'DRAG_MOVED',
  end: 'DRAG_ENDED',
} as const;

interface DragBody {
  action?: string | null;
  scheduleId?: string | null;
  day?: number | null;
  period?: number | null;
  span?: number | null;
  dragId?: string | null;
}

/**
 * POST /api/generations/[id]/drag — relay a live drag gesture to every other
 * authorized viewer of the generation (Java TimetableGenerationController.drag).
 * Purely ephemeral presence: nothing is stored or mutated server-side.
 */
export async function POST(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { generationId } = await params;
  const guard = await requireHodOrAdmin(identity);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  const body = (await request.json().catch(() => null)) as DragBody | null;
  const action = typeof body?.action === 'string' ? body.action : null;
  const type = action && (action === 'start' || action === 'move' || action === 'end') ? DRAG_EVENTS[action] : undefined;
  if (!type) return badRequest("action must be one of 'start' | 'move' | 'end'");

  emitTimetableEvent({
    type,
    generationId,
    scheduleId: typeof body?.scheduleId === 'string' ? body.scheduleId : null,
    staffId: identity.userId,
    staffName: identity.name ?? undefined,
    actorRole: identity.role,
    day: typeof body?.day === 'number' ? body.day : null,
    period: typeof body?.period === 'number' ? body.period : null,
    span: typeof body?.span === 'number' ? body.span : null,
    dragId: typeof body?.dragId === 'string' ? body.dragId.slice(0, 128) : null,
  });
  return NextResponse.json({ ok: true });
}
