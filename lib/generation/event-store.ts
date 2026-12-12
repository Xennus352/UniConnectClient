// ============================================================================
// lib/generation/event-store.ts
//
// Durable, idempotent event persistence for the generation lifecycle.
//
// Design contract (PHASE_2G112):
//   • The authoritative lifecycle is generationSessions / generationJobs —
//     never this collection. Event writes NEVER alter generation or job state.
//   • One event per (generationId, eventType, identity) per attempt, where
//     identity is the attemptId when present, else the jobId. Re-emitting the
//     same logical event (restart, reclaim, retry) is a no-op.
//   • Writes are awaited (tracked) and drained before the caller closes the
//     Mongo client or exits. Fire-and-forget is not allowed.
//   • Bounded retry with backoff (3 attempts) for transient failures.
//   • Duplicate delivery is success, not an error.
//   • Terminal failures are logged with full context and counted; they never
//     throw into the dispatch path and never mark a generation FAILED.
//   • This module is plain node, no Next.js imports; the caller injects the Db.
//
// NOTE on ordering: sequences are allocated as (max persisted sequence for the
// generation) + 1 at write time. With a single dispatcher per job this is
// strictly ordered; a hard interleaving guarantee would require a unique
// index (see scripts/migrations/20261110_generation_events_eventkey.mjs).
// Consumers must order by (sequence, _id).
// ============================================================================

import { randomUUID } from 'node:crypto';
import type { Db, Document } from 'mongodb';

export const EVENT_COLLECTION = 'generationEvents';

export interface GenerationEventInput {
  generationId: string;
  eventType: string;
  /** jobId, when known (always known for dispatcher-side events). */
  jobId?: string | null;
  /** attemptId, when known (always known for worker-side events). */
  attemptId?: string | null;
  /** Free-form detail; merged under `payload.reason` semantics is avoided — stored as-is. */
  payload: Record<string, unknown>;
}

export interface GenerationEventDocument {
  _id: unknown;
  eventId: string;
  generationId: string;
  jobId: string | null;
  attemptId: string | null;
  eventType: string;
  /** Deterministic identity used for idempotency: generationId:eventType:identity. */
  eventKey: string;
  sequence: number;
  payload: Record<string, unknown>;
  createdAt: Date;
}

/** Identity = attemptId when present, else jobId, else empty. */
export function eventIdentityOf(input: Pick<GenerationEventInput, 'attemptId' | 'jobId'>): string {
  return String(input.attemptId ?? input.jobId ?? '');
}

/** Deterministic idempotency key for a logical lifecycle event. */
export function eventKeyOf(input: Pick<GenerationEventInput, 'generationId' | 'eventType' | 'attemptId' | 'jobId'>): string {
  return `${input.generationId}:${input.eventType}:${eventIdentityOf(input)}`;
}

const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [50, 100, 200];
const MAX_PAYLOAD_BYTES = 16 * 1024;

function payloadSizeBytes(payload: Record<string, unknown>): number {
  try {
    return Buffer.byteLength(JSON.stringify(payload), 'utf8');
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/** Bounded payload; never lets diagnostics bloat the durable store. */
export function boundPayload(payload: Record<string, unknown>): Record<string, unknown> {
  if (payloadSizeBytes(payload) <= MAX_PAYLOAD_BYTES) return payload;
  const marker = '[truncated:event-payload-exceeds-16KB]';
  const diag = payload['diagnostics'];
  if (diag && typeof diag === 'object') {
    return { ...payload, diagnostics: marker };
  }
  return { truncated: true, marker, eventType: payload['type'] ?? payload['eventType'] ?? 'unknown' };
}

const TRANSIENT_RE =
  /timed out|timeout|ECONNRESET|ECONNREFUSED|EPIPE|MongoServerSelection|topology|socket hang up|connection reset/i;

function isTransientError(error: unknown): boolean {
  const code = (error as { code?: string | number })?.code;
  if (code === 11000) return false; // duplicate key — handled as duplicate, not retried
  if (typeof code === 'string' && /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|ENETUNREACH|EAI_AGAIN/.test(code)) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  return TRANSIENT_RE.test(message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface AppendResult {
  ok: boolean;
  duplicate: boolean;
  attempts: number;
  sequence: number | null;
  error: string | null;
}

export class GenerationEventStore {
  private readonly events;
  private pending = new Set<Promise<void>>();
  private writeFailures = 0;
  private duplicates = 0;
  private written = 0;
  /**
   * Serializes sequence allocation + upsert so concurrent appends cannot
   * read the same "max sequence" and interleave. Single-process dispatcher
   * correctness; no external coordinator required.
   */
  private sequenceQueue: Promise<void> = Promise.resolve();

  constructor(db: Db) {
    this.events = db.collection<Document>(EVENT_COLLECTION);
  }

  /** Synchronous fire — the write is tracked; `drain()` awaits all tracked writes. */
  append(input: GenerationEventInput): void {
    const task = this.appendNow(input)
      .then((result) => {
        if (!result.ok && !result.duplicate) this.writeFailures += 1;
        if (result.duplicate) this.duplicates += 1;
        if (result.ok && !result.duplicate) this.written += 1;
      })
      .finally(() => {
        this.pending.delete(task);
      });
    this.pending.add(task);
  }

  /** Awaited write with bounded retry. Serialized per generation. */
  async appendNow(input: GenerationEventInput): Promise<AppendResult> {
    const eventKey = eventKeyOf(input);
    const attemptId = input.attemptId ?? null;
    const jobId = input.jobId ?? null;

    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    // Chain onto the previous critical section; keep the queue alive even if
    // a previous run failed.
    const previous = this.sequenceQueue;
    this.sequenceQueue = previous.then(() => gate);
    await previous;

    try {
      let lastError: unknown = null;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
          const last = await this.events
            .find({ generationId: input.generationId })
            .sort({ sequence: -1, _id: -1 })
            .limit(1)
            .project({ sequence: 1 })
            .toArray();
          const sequence = ((last[0]?.sequence as number | undefined) ?? 0) + 1;

          const doc = {
            eventId: randomUUID(),
            generationId: input.generationId,
            jobId,
            attemptId,
            eventType: input.eventType,
            eventKey,
            sequence,
            payload: boundPayload(input.payload),
            createdAt: new Date(),
          } satisfies Omit<GenerationEventDocument, '_id'>;

          const filter = { generationId: input.generationId, eventKey };
          const result = await this.events.updateOne(filter, { $setOnInsert: doc }, { upsert: true });
          if (result.upsertedCount === 0) {
            return { ok: true, duplicate: true, attempts: attempt, sequence: null, error: null };
          }
          return { ok: true, duplicate: false, attempts: attempt, sequence, error: null };
        } catch (error) {
          const code = (error as { code?: number })?.code;
          if (code === 11000) {
            return { ok: true, duplicate: true, attempts: attempt, sequence: null, error: null };
          }
          lastError = error;
          if (!isTransientError(error) || attempt === MAX_ATTEMPTS) {
            break;
          }
          await sleep(BACKOFF_MS[attempt - 1] + Math.floor(Math.random() * 25));
        }
      }

      const error = lastError instanceof Error ? lastError.message : String(lastError ?? 'unknown');
      console.error(
        JSON.stringify({
          scope: 'generation-dispatcher',
          event: 'generation_event_write_failed',
          generationId: input.generationId,
          eventType: input.eventType,
          jobId,
          attemptId,
          eventKey,
          error,
        }),
      );
      return { ok: false, duplicate: false, attempts: MAX_ATTEMPTS, sequence: null, error };
    } finally {
      resolveGate();
    }
  }

  /** Await every tracked write; call before closing the Mongo client or exiting. */
  async drain(): Promise<{ written: number; duplicates: number; failures: number }> {
    while (this.pending.size > 0) {
      const batch = [...this.pending];
      await Promise.allSettled(batch);
    }
    return { written: this.written, duplicates: this.duplicates, failures: this.writeFailures };
  }

  writeFailureCount(): number {
    return this.writeFailures;
  }

  duplicatesCount(): number {
    return this.duplicates;
  }
}
