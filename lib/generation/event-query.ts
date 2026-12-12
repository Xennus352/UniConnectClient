// ============================================================================
// lib/generation/event-query.ts
//
// Pure query builder for the generation events API. No Next.js imports.
// ============================================================================

export const EVENT_MAX_LIMIT = 512;
export const EVENT_DEFAULT_LIMIT = 512;

export interface EventQueryParams {
  generationId: string;
  /** Raw sinceSequenceNumber query value (null when absent). */
  sinceSequenceNumber: string | null;
  /** Raw limit query value (null when absent). */
  limit: string | null;
}

export type EventQueryResult =
  | { ok: true; query: Record<string, unknown>; limit: number; sort: Array<[string, 1]> }
  | { ok: false; message: string };

/**
 * Build the Mongo filter for the events API.
 *
 * Rules:
 *   • Absent sinceSequenceNumber → NO sequence filter (return all events for
 *     the generation). The previous implementation used `{}` as an equality
 *     match, which returned zero events for every generation.
 *   • sinceSequenceNumber must be a non-negative integer when present;
 *     anything else is a 400.
 *   • Ordering is deterministic: sequence asc, then createdAt asc, then _id.
 */
export function buildEventsQuery(params: EventQueryParams): EventQueryResult {
  const query: Record<string, unknown> = { generationId: params.generationId };

  if (params.sinceSequenceNumber !== null) {
    const raw = params.sinceSequenceNumber.trim();
    const parsed = Number(raw);
    if (raw === '' || !Number.isInteger(parsed) || parsed < 0) {
      return { ok: false, message: 'sinceSequenceNumber must be a non-negative integer' };
    }
    if (parsed > Number.MAX_SAFE_INTEGER) {
      return { ok: false, message: 'sinceSequenceNumber is out of range' };
    }
    query['sequence'] = { $gt: parsed };
  }

  let limit = EVENT_DEFAULT_LIMIT;
  if (params.limit !== null) {
    const raw = params.limit.trim();
    const parsed = Number(raw);
    if (raw === '' || !Number.isInteger(parsed) || parsed < 1) {
      return { ok: false, message: 'limit must be a positive integer' };
    }
    limit = Math.min(EVENT_MAX_LIMIT, parsed);
  }

  return {
    ok: true,
    query,
    limit,
    sort: [
      ['sequence', 1],
      ['createdAt', 1],
      ['_id', 1],
    ],
  };
}
