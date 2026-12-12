// ============================================================================
// lib/generation/event-adapter.ts
//
// Pure, dependency-free normalization for dispatcher and worker lifecycle
// events. Single pipeline: both contexts funnel into GenerationEventStore.
//   • Dispatcher events  → normalized to a persisted generation lifecycle event.
//   • Worker events      → collected (never persisted directly); merged into
//                          the dispatcher's `generation_completed` payload at
//                          emission time so exactly one completion document
//                          exists per attempt, carrying the solver diagnostics.
// ============================================================================

import type { GenerationEventInput } from './event-store.ts';

export interface DispatcherEventLike {
  type: string;
  jobId?: string;
  generationId?: string;
  attemptId?: string;
  workerId?: string;
  scheduleCount?: number;
  durationMs?: number;
  reason?: string;
  retryStatus?: string;
  diagnostics?: unknown;
  termId?: unknown;
}

const PERSISTED_TYPES = new Set([
  'job_claimed',
  'attempt_started',
  'generation_completed',
  'generation_terminal_elsewhere',
  'generation_retry',
  'generation_failed',
  'dispatcher_error',
]);

/** Normalize a dispatcher lifecycle event. Returns null for global events that
 *  are not scoped to one generation (they stay console-only by design). */
export function normalizeDispatchEvent(event: DispatcherEventLike): GenerationEventInput | null {
  if (!event || typeof event !== 'object') return null;
  const generationId = typeof event.generationId === 'string' && event.generationId.length > 0 ? event.generationId : null;
  if (!generationId) return null;
  const eventType = String(event.type ?? 'unknown');
  if (!PERSISTED_TYPES.has(eventType) && eventType !== 'generation_completed') {
    // Unknown type — persist best-effort under its own name; never drop silently.
  }
  const attemptId = typeof event.attemptId === 'string' && event.attemptId.length > 0 ? event.attemptId : null;
  const jobId = typeof event.jobId === 'string' && event.jobId.length > 0 ? event.jobId : null;
  const identity = attemptId ?? jobId ?? '';
  const reason = typeof event.reason === 'string' && event.reason.length > 0 ? event.reason : undefined;

  return {
    generationId,
    eventType,
    jobId,
    attemptId,
    payload: { ...event, identity },
  };
}

/** Collector for the worker's `timetable:event` emission. The dispatcher wires
 *  the worker's onEvent to this; the worker's diagnostics ride along into the
 *  dispatcher-level completion event instead of a competing document. */
export class WorkerEventCollector {
  private last:
    | {
        generationId: string;
        type: string;
        attemptId?: string;
        termId?: string;
        scheduleCount?: number;
        diagnostics?: unknown;
        reason?: string;
      }
    | null = null;

  /** Worker onEvent signature: (generationId, event, payload). */
  capture(generationId: string, event: string, payload: unknown): void {
    if (event !== 'timetable:event' || !payload || typeof payload !== 'object') return;
    const p = payload as Record<string, unknown>;
    if (typeof p['generationId'] === 'string' && p['generationId'] !== generationId) return;
    this.last = {
      generationId,
      type: String(p['type'] ?? 'UNKNOWN'),
      attemptId: typeof p['attemptId'] === 'string' ? (p['attemptId'] as string) : undefined,
      termId: typeof p['termId'] === 'string' ? (p['termId'] as string) : undefined,
      scheduleCount: typeof p['scheduleCount'] === 'number' ? (p['scheduleCount'] as number) : undefined,
      diagnostics: p['diagnostics'],
      reason: typeof p['reason'] === 'string' ? (p['reason'] as string) : undefined,
    };
  }

  snapshot() {
    return this.last;
  }

  reset(): void {
    this.last = null;
  }
}

/** Merge the worker's collected completion payload into the dispatcher's
 *  generation_completed event. Exactly one completion document per attempt. */
export function mergeCompletedPayload(
  event: DispatcherEventLike,
  worker: ReturnType<WorkerEventCollector['snapshot']>,
): DispatcherEventLike {
  if (event.type !== 'generation_completed' || !worker) return event;
  return {
    ...event,
    scheduleCount:
      typeof event.scheduleCount === 'number' ? event.scheduleCount : worker.scheduleCount,
    diagnostics: worker.diagnostics ?? event['diagnostics'],
    termId: worker.termId ?? event['termId'],
  };
}
