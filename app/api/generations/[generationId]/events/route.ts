import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';
import { buildEventsQuery } from '@/lib/generation/event-query';

type Ctx = { params: Promise<{ generationId: string }> };

interface GenerationEvent {
  eventType: string;
  payload: unknown;
  sequence: number;
  createdAt: string;
}

interface EventsPage {
  events: GenerationEvent[];
  lastSequenceNumber: number;
  hasMore: boolean;
}

/**
 * GET /api/generations/[id]/events
 *
 * Retrieve generation lifecycle events from the durable event store since a
 * given sequence number. The frontend can use the `lastSequenceNumber` from a
 * previous call to fetch only new events, supporting reconnection recovery.
 *
 *   • Authenticated users only; scoped to the requested generationId.
 *   • Absent sinceSequenceNumber → returns all events for the generation
 *     (bounded by `limit`, default 512).
 *   • ?sinceSequenceNumber=N → events with sequence > N (non-negative integer).
 *   • ?limit=N → page size (1..512).
 *   • Ordered deterministically by (sequence, createdAt, _id).
 */
export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  // Durable lifecycle events are operational data (solver internals, attempt
  // metadata) — HOD/Admin only, same class as telemetry.
  const guard = await requireHodOrAdmin(identity);
  if (!guard.ok) {
    return NextResponse.json({ message: guard.message }, { status: 403 });
  }

  const { generationId } = await params;

  const generation = await collection<{ _id: string }>(COL.generationSessions).findOne({
    _id: generationId,
  });
  if (!generation) {
    return NextResponse.json({ events: [], lastSequenceNumber: 0, hasMore: false });
  }

  const url = new URL(_request.url);
  const sinceSequenceNumber = url.searchParams.get('sinceSequenceNumber');
  const limitParam = url.searchParams.get('limit');

  const built = buildEventsQuery({ generationId, sinceSequenceNumber, limit: limitParam });
  if (built.ok === false) {
    return NextResponse.json({ message: built.message }, { status: 400 });
  }

  const events = await collection<{
    generationId: string;
    eventType: string;
    payload: unknown;
    sequence: number;
    createdAt: Date;
  }>(COL.generationEvents)
    .find(built.query)
    .sort(built.sort)
    .limit(built.limit)
    .toArray();

  const formattedEvents = events.map((e) => ({
    eventType: e.eventType,
    payload: e.payload,
    sequence: e.sequence,
    createdAt: e.createdAt.toISOString(),
  }));

  const lastSequenceNumber = events.length > 0 ? events[events.length - 1].sequence : 0;
  const hasMore = events.length === built.limit;

  return NextResponse.json<EventsPage>({
    events: formattedEvents,
    lastSequenceNumber,
    hasMore,
  });
}
