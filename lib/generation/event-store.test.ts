// lib/generation/event-store.test.ts
//
// Pure, database-free tests for the durable event store and adapter.
// Run with:
//   node --experimental-transform-types lib/generation/event-store.test.ts

import {
  GenerationEventStore,
  eventIdentityOf,
  eventKeyOf,
  boundPayload,
} from './event-store.ts';
import {
  normalizeDispatchEvent,
  mergeCompletedPayload,
  WorkerEventCollector,
} from './event-adapter.ts';

let passes = 0;
let failures = 0;

function assert(cond: boolean, msg: string): void {
  if (cond) passes++;
  else {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
}

function assertEqual(actual: unknown, expected: unknown, msg: string): void {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${msg} (actual=${JSON.stringify(actual)}, expected=${JSON.stringify(expected)})`,
  );
}

// ---------------------------------------------------------------------------
// Fake in-memory collection (Map-backed)
// ---------------------------------------------------------------------------

class FakeCursor {
  private items: any[];
  constructor(items: any[]) {
    this.items = items;
  }
  sort(spec: Record<string, 1 | -1>): this {
    const [key, dir] = Object.entries(spec)[0] as [string, 1 | -1];
    this.items = [...this.items].sort((a, b) => {
      const av = a[key] ?? 0;
      const bv = b[key] ?? 0;
      return (av < bv ? -1 : av > bv ? 1 : 0) * dir;
    });
    return this;
  }
  limit(n: number): this {
    this.items = this.items.slice(0, n);
    return this;
  }
  project(): this {
    return this;
  }
  async toArray(): Promise<any[]> {
    return this.items;
  }
}

class FakeCollection {
  readonly docs: any[] = [];
  failTimes = 0;
  failWith: 'transient' | 'permanent' | null = null;
  delayMs = 0;
  private sortSpec: Record<string, 1 | -1> = { sequence: 1 };

  find(filter: Record<string, any>): FakeCursor {
    let items = this.docs.filter((d) =>
      Object.entries(filter).every(([k, v]) => {
        if (v === undefined) return true;
        return JSON.stringify(d[k]) === JSON.stringify(v);
      }),
    );
    return new FakeCursor(items);
  }
  async updateOne(
    filter: Record<string, any>,
    update: { $setOnInsert: any },
    options: { upsert?: boolean },
  ): Promise<{ upsertedCount: number; matchedCount: number }> {
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failTimes > 0 && this.failWith) {
      this.failTimes -= 1;
      if (this.failWith === 'transient') {
        const err = new Error('MongoServerSelectionError: socket hang up');
        throw err;
      }
      throw new Error('fsync permanent failure');
    }
    const found = this.docs.find((d) =>
      Object.entries(filter).every(([k, v]) => JSON.stringify(d[k]) === JSON.stringify(v)),
    );
    if (found) return { upsertedCount: 0, matchedCount: 1 };
    if (options?.upsert) {
      this.docs.push({ ...update.$setOnInsert, _id: `fake-${this.docs.length}` });
      return { upsertedCount: 1, matchedCount: 0 };
    }
    return { upsertedCount: 0, matchedCount: 0 };
  }
}

function fakeDb(collection: FakeCollection): any {
  return { collection: () => collection };
}

// ---------------------------------------------------------------------------
// eventKey / identity
// ---------------------------------------------------------------------------

{
  assertEqual(eventIdentityOf({ attemptId: 'a', jobId: 'j' }), 'a', 'attemptId wins for identity');
  assertEqual(eventIdentityOf({ attemptId: null, jobId: 'j' }), 'j', 'jobId used when no attemptId');
  assertEqual(eventIdentityOf({}), '', 'empty identity when neither is present');
  assertEqual(eventKeyOf({ generationId: 'g', eventType: 'generation_completed', attemptId: 'a', jobId: 'j' }), 'g:generation_completed:a', 'eventKey format');
  assertEqual(eventKeyOf({ generationId: 'g', eventType: 'job_claimed', attemptId: null, jobId: 'g:1' }), 'g:job_claimed:g:1', 'eventKey for job_claimed');
}

// ---------------------------------------------------------------------------
// boundPayload
// ---------------------------------------------------------------------------

{
  const small = boundPayload({ a: 1 });
  assertEqual(small, { a: 1 }, 'small payload passes through');
  const big: Record<string, unknown> = { diagnostics: { blob: 'x'.repeat(20 * 1024) } };
  const truncated = boundPayload(big);
  assert(truncated.diagnostics === '[truncated:event-payload-exceeds-16KB]', 'oversized diagnostics are bounded');
  const bigFlat = boundPayload({ blob: 'x'.repeat(20 * 1024) });
  assert(bigFlat.truncated === true, 'oversized flat payload is replaced with a bounded marker');
}

// ---------------------------------------------------------------------------
// append + drain + sequence
// ---------------------------------------------------------------------------

{
  const collection = new FakeCollection();
  const store = new GenerationEventStore(fakeDb(collection));
  store.append({ generationId: 'g', eventType: 'job_claimed', jobId: 'g:1', payload: { type: 'job_claimed' } });
  store.append({ generationId: 'g', eventType: 'attempt_started', attemptId: 'a1', payload: { type: 'attempt_started' } });
  store.append({ generationId: 'g', eventType: 'generation_completed', attemptId: 'a1', payload: { type: 'generation_completed' } });
  await store.drain();
  assertEqual(collection.docs.length, 3, 'all three events persisted');
  assertEqual(collection.docs.map((d) => d.sequence), [1, 2, 3], 'sequences allocate monotonically per generation');
  assertEqual(
    collection.docs.map((d) => d.eventKey),
    ['g:job_claimed:g:1', 'g:attempt_started:a1', 'g:generation_completed:a1'],
    'event keys persisted',
  );
}

// ---------------------------------------------------------------------------
// Duplicate delivery is a no-op
// ---------------------------------------------------------------------------

{
  const collection = new FakeCollection();
  const store = new GenerationEventStore(fakeDb(collection));
  store.append({ generationId: 'g2', eventType: 'generation_completed', attemptId: 'a1', payload: { type: 'generation_completed' } });
  store.append({ generationId: 'g2', eventType: 'generation_completed', attemptId: 'a1', payload: { type: 'generation_completed' } });
  store.append({ generationId: 'g2', eventType: 'generation_completed', attemptId: 'a1', payload: { type: 'generation_completed', extra: true } });
  await store.drain();
  assertEqual(collection.docs.length, 1, 'identical logical events store exactly one document');
  assertEqual(store.duplicatesCount(), 2, 'two re-emissions counted as duplicates');
}

// ---------------------------------------------------------------------------
// Transient failure is retried; permanent failure is logged and counted
// ---------------------------------------------------------------------------

{
  const collection = new FakeCollection();
  const store = new GenerationEventStore(fakeDb(collection));
  collection.failWith = 'transient';
  collection.failTimes = 2;
  const result = await store.appendNow({
    generationId: 'g3',
    eventType: 'job_claimed',
    jobId: 'g3:1',
    payload: { type: 'job_claimed' },
  });
  assertEqual(result.ok, true, 'transient failures are retried to success');
  assertEqual(collection.docs.length, 1, 'event persisted after retry');
  assertEqual(result.attempts, 3, 'two failures then success');
}

{
  const collection = new FakeCollection();
  collection.failWith = 'permanent';
  collection.failTimes = 99;
  const store = new GenerationEventStore(fakeDb(collection));
  const originalError = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => { logged.push(String(args[0])); };
  store.append({
    generationId: 'g4',
    eventType: 'generation_completed',
    attemptId: 'a1',
    payload: { type: 'generation_completed' },
  });
  const drained = await store.drain();
  console.error = originalError;
  assertEqual(drained.failures, 1, 'permanent failure counted in the drain summary');
  assertEqual(collection.docs.length, 0, 'nothing persisted on permanent failure');
  assertEqual(logged.filter((l) => l.includes('generation_event_write_failed')).length, 1, 'terminal failure logged with context');
  assertEqual(logged[0].includes('g4') && logged[0].includes('generation_completed'), true, 'log carries generationId and eventType');
  assertEqual(store.writeFailureCount(), 1, 'failure is counted');
}

// ---------------------------------------------------------------------------
// drain waits for delayed writes (shutdown safety)
// ---------------------------------------------------------------------------

{
  const collection = new FakeCollection();
  collection.delayMs = 30;
  const store = new GenerationEventStore(fakeDb(collection));
  for (let i = 0; i < 4; i++) {
    store.append({ generationId: 'g5', eventType: `e${i}`, jobId: 'g5:1', payload: { i } });
  }
  await store.drain();
  assertEqual(collection.docs.length, 4, 'drain waits for outstanding writes before returning');
}

// ---------------------------------------------------------------------------
// Adapter: normalizeDispatchEvent
// ---------------------------------------------------------------------------

{
  assertEqual(normalizeDispatchEvent({ type: 'generation_completed', generationId: 'g', jobId: 'g:1', attemptId: 'a', scheduleCount: 7 }), {
    generationId: 'g',
    eventType: 'generation_completed',
    jobId: 'g:1',
    attemptId: 'a',
    payload: { type: 'generation_completed', generationId: 'g', jobId: 'g:1', attemptId: 'a', scheduleCount: 7, identity: 'a' },
  }, 'completion event normalizes with identity from attemptId');

  assertEqual(normalizeDispatchEvent({ type: 'job_claimed', generationId: 'g', jobId: 'g:1' })?.eventType, 'job_claimed', 'job_claimed persists');
  assertEqual(normalizeDispatchEvent({ type: 'leases_recovered', recovered: 2 } as never), null, 'global events are skipped for persistence');
  assertEqual(normalizeDispatchEvent({ type: 'generation_terminal_elsewhere', jobId: 'g:1', generationId: 'g', reason: 'stale' }), {
    generationId: 'g',
    eventType: 'generation_terminal_elsewhere',
    jobId: 'g:1',
    attemptId: null,
    payload: { type: 'generation_terminal_elsewhere', jobId: 'g:1', generationId: 'g', reason: 'stale', identity: 'g:1' },
  }, 'terminal_elsewhere keyed by jobId');
}

// ---------------------------------------------------------------------------
// Adapter: worker collector + merge
// ---------------------------------------------------------------------------

{
  const collector = new WorkerEventCollector();
  collector.capture('g', 'timetable:event', { type: 'GENERATION_COMPLETED', generationId: 'g', attemptId: 'a1', termId: 'term-x', scheduleCount: 1, diagnostics: { totalNodes: 4242 } });
  collector.capture('g', 'something-else', { type: 'GENERATION_COMPLETED', generationId: 'g' });
  assertEqual(collector.snapshot()?.diagnostics as any, { totalNodes: 4242 }, 'worker diagnostics captured');
  const merged = mergeCompletedPayload({ type: 'generation_completed', generationId: 'g', jobId: 'g:1', attemptId: 'a1', scheduleCount: 1, durationMs: 99 }, collector.snapshot());
  assertEqual((merged as any).diagnostics, { totalNodes: 4242 }, 'diagnostics merged into completion payload');
  assertEqual((merged as any).durationMs, 99, 'dispatcher durationMs preserved');
  assertEqual((merged as any).scheduleCount, 1, 'scheduleCount preserved');

  const collectorNoop = new WorkerEventCollector();
  const untouched = mergeCompletedPayload({ type: 'generation_completed', generationId: 'g', jobId: 'g:1', attemptId: 'a1', scheduleCount: 3, durationMs: 5 } as never, collectorNoop.snapshot());
  assertEqual((untouched as any).scheduleCount, 3, 'merge with empty collector keeps dispatcher payload');

  const failedMerge = mergeCompletedPayload({ type: 'generation_failed', generationId: 'g', reason: 'boom' }, collector.snapshot());
  assertEqual((failedMerge as any).type, 'generation_failed', 'non-completion events are not merged');
}

console.log(`\n${passes} passed, ${failures} failed`);
process.exitCode = failures === 0 ? 0 : 1;
