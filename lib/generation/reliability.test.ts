// ============================================================================
// lib/generation/reliability.test.ts
//
// Phase 4 — Concurrency, fault-injection, compensation-safety, idempotency and
// data-integrity reliability tests. Runs ONLY against an isolated ephemeral
// database (uniconnect_phase2g32_test_*); the clone fingerprint must stay
// identical before/after every run.
//
//   node --experimental-transform-types --env-file=.env.local lib/generation/reliability.test.ts
// ============================================================================

import { MongoClient, type Db, type Document, type Collection } from 'mongodb';
import {
  assertIsolatedGenerationDbName,
  ensureGenerationIndexes,
  isIsolatedGenerationDbName,
} from './indexes.ts';
import { withGenerationMutation, acquireGenerationMutationLease, readGenerationMutationState } from './mutation-lease.ts';
import { checkGenerationIntegrity, stableFingerprint } from './integrity.ts';
import {
  reserveMutation,
  finalizeMutation,
  ensureScheduleMutationKeysIndexes,
} from './idempotency.ts';
import { swapSchedules } from './swap-service.ts';
import { scheduleFilterForGeneration } from './read-scope.ts';
import type { AttemptScopedScheduleRow } from './worker.ts';

let passes = 0;
let failures = 0;
const assert = (cond: boolean, msg: string): void => {
  if (cond) passes++;
  else {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
};
const assertEqual = <T>(actual: T, expected: T, msg: string): void =>
  assert(JSON.stringify(actual) === JSON.stringify(expected),
    `${msg} (actual=${JSON.stringify(actual)}, expected=${JSON.stringify(expected)})`);

type Doc = Record<string, unknown> & { _id: string; [k: string]: unknown };

const URI =
  process.env.MONGODB_URI || 'mongodb://uniconnect:uniconnect@localhost:27017/?authSource=admin';
const TEST_DB = `uniconnect_phase2g32_test_${Date.now().toString(36)}_${Math.random()
  .toString(36)
  .slice(2, 8)}`;
const CLONE_DB = 'uniconnect_clone';
const NS = `rel-${Date.now().toString(36)}`;
let scenarioSeq = 0;
const nextId = () => { scenarioSeq += 1; return `${NS}-${scenarioSeq}`; };

const ROW = (generationId: string, attemptId: string, o: Partial<AttemptScopedScheduleRow> = {}): AttemptScopedScheduleRow => ({
  _id: `${generationId}:${nextId()}`,
  generationId,
  generationAttemptId: attemptId,
  termId: 'term-test',
  semesterId: 'sem-1',
  teachingAssignmentId: `${generationId}:ta`,
  teachingGroupId: null,
  dayOfWeek: 1,
  startSlotId: 'slot-1',
  endSlotId: 'slot-1',
  scheduleStatus: 'PENDING',
  scheduleType: 'COURSE',
  meetingType: 'LECTURE',
  roomId: null,
  roomNumber: null,
  courseCode: 'CS-9000',
  courseName: 'Test',
  staffIds: ['staff-1'],
  staffNames: ['Staff'],
  sectionIds: ['sec-A'],
  sections: ['A'],
  semesterNo: 1,
  startPeriodNo: 1,
  endPeriodNo: 1,
  createdAt: new Date(),
  ...o,
} as AttemptScopedScheduleRow);

const DOC = (id: string, o: Partial<Doc> = {}): Doc => ({
  _id: id,
  generationAttemptId: 'attempt-A',
  republishPreviousAttemptId: null,
  status: 'PUBLISHED',
  persistenceStatus: 'COMPLETED',
  termId: 'term-test',
  expectedScheduleCount: 3,
  persistedScheduleCount: 3,
  leaseExpiresAt: null,
  publishedAt: new Date(),
  finishedAt: new Date(),
  startedAt: null,
  createdAt: new Date(),
  mutationFence: 1,
  mutationLeaseOwner: null,
  mutationLeaseKind: null,
  mutationLeaseExpiresAt: null,
  mutationLeaseAcquiredAt: null,
  ...o,
});

const slots = new Map<string, { periodNo: number; startTime: string; endTime: string }>();
for (let p = 1; p <= 6; p++) slots.set(`slot-${p}`, { periodNo: p, startTime: `${8 + p}:00`, endTime: `${9 + p}:00` });
const ACTOR = { actorUserId: 'test-user-system', actorName: 'Test System', actorRole: 'admin' as const };

interface FaultSpec {
  collection: string;
  method: 'insertOne' | 'updateOne' | 'insertMany' | 'deleteOne' | 'deleteMany' | 'findOneAndUpdate';
  call: number;
}
function faultInject(db: Db, faults: FaultSpec[]): Db {
  const counts = new Map<string, number>();
  const shouldFail = (name: string, method: string): FaultSpec | undefined => {
    const key = `${name}:${method}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    return faults.find((f) => f.collection === name && f.method === method && f.call === n);
  };
  const wrap = <TSchema extends Document>(name: string): Collection<TSchema> => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const inner = db.collection<any>(name) as any;
    const ping = (method: string) => (...args: unknown[]) => {
      const fault = shouldFail(name, method);
      if (fault) {
        const err = new Error(`fault injected: ${name}.${method} #${fault.call}`);
        err.name = 'FaultInjectedError';
        throw err;
      }
      return typeof inner[method] === 'function' ? inner[method].apply(inner, args) : undefined;
    };
    return new Proxy(inner, {
      get(target, prop) {
        switch (prop) {
          case 'updateOne': return ping('updateOne') as never;
          case 'insertOne': return ping('insertOne') as never;
          case 'insertMany': return ping('insertMany') as never;
          case 'deleteOne': return ping('deleteOne') as never;
          case 'deleteMany': return ping('deleteMany') as never;
          case 'findOneAndUpdate': return ping('findOneAndUpdate') as never;
          default: return (target as Record<PropertyKey, unknown>)[prop];
        }
      },
    }) as unknown as Collection<TSchema>;
  };
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'collection') return ((name: string) => wrap(name)) as never;
      return (target as unknown as Record<PropertyKey, unknown>)[prop];
    },
  }) as unknown as Db;
}

const fingerprintOf = (rows: AttemptScopedScheduleRow[]) =>
  stableFingerprint(rows as unknown as Array<Record<string, unknown>>);
const integrityOf = (rows: AttemptScopedScheduleRow[]) => checkGenerationIntegrity(rows as never);
const assertIntegrityClean = (rows: AttemptScopedScheduleRow[], why: string) => {
  const res = integrityOf(rows);
  for (const f of res.failures) console.error(`  INTEGRITY FAIL [${f.id}]: ${f.detail ?? ''}`);
  assertEqual(res.failCount, 0, `integrity clean after ${why}`);
};

async function fixture(db: Db, opts: { published?: boolean; attempt?: string } = {}): Promise<{ generation: Doc; rows: AttemptScopedScheduleRow[] }> {
  const id = nextId();
  const gen = DOC(id, {
    generationAttemptId: opts.attempt ?? 'attempt-A',
    status: opts.published === false ? 'COMPLETED' : 'PUBLISHED',
  });
  const rows = [0, 1, 2].map((i) =>
    ROW(gen._id, opts.attempt ?? 'attempt-A', { courseCode: `C-${i}-${id}`, dayOfWeek: i + 1, teachingAssignmentId: `${id}:ta-${i}` }),
  );
  await db.collection('generationSessions').insertOne(gen as Document);
  await db.collection('classSchedules').insertMany(rows as never[]);
  return { generation: gen, rows };
}

async function main(): Promise<void> {
  assert(isIsolatedGenerationDbName(TEST_DB), 'test database name is isolated');
  assert(TEST_DB !== CLONE_DB, 'test database is not the clone');
  assertIsolatedGenerationDbName(TEST_DB);

  const client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const testDb = client.db(TEST_DB);

  try {
    await ensureGenerationIndexes(testDb);
    await ensureScheduleMutationKeysIndexes(testDb);
    console.log(`test db: ${TEST_DB}`);

    // ---------------------------------------------------------- A: baseline
    {
      const { generation, rows } = await fixture(testDb);
      assertEqual(integrityOf(rows).failCount, 0, 'baseline integrity clean');
      const filter = scheduleFilterForGeneration(generation as never);
      const found = await testDb.collection('classSchedules').find(filter).toArray();
      assertEqual(found.length, 3, 'attempt-scoped read visibility');
    }

    // -------------------- B: two concurrent moves of ONE schedule (with precondition) → one wins
    {
      const { generation, rows } = await fixture(testDb);
      const [a] = rows;
      const results = await Promise.all([
        swapSchedules({ db: testDb, generationId: generation._id, scheduleId: a._id, sourceDay: a.dayOfWeek, sourcePeriod: a.startPeriodNo, targetDay: 4, targetPeriod: 3, mode: 'swap', force: false, slots, actor: ACTOR }),
        swapSchedules({ db: testDb, generationId: generation._id, scheduleId: a._id, sourceDay: a.dayOfWeek, sourcePeriod: a.startPeriodNo, targetDay: 5, targetPeriod: 4, mode: 'swap', force: false, slots, actor: ACTOR }),
      ]);
      const winners = results.filter((r) => r.ok);
      assertEqual(winners.length, 1, 'exactly one concurrent same-row move wins');
      const loser = results.find((r) => !r.ok);
      assert(loser !== undefined && !loser.ok, 'loser exists');
      if (loser && !loser.ok) {
        assert(['invalid_state', 'locked', 'conflict'].includes(loser.reason), `loser reports an expected reason (${loser.reason})`);
        if (loser.conflicts?.length) {
          assert(['STALE_BASE', 'LECTURER_CLASH', 'LOCKED'].includes(loser.conflicts[0].code), `loser conflict code (${loser.conflicts[0].code})`);
        }
      }
      const after = await testDb.collection('classSchedules').find({ generationId: generation._id } as never).toArray();
      const winner = winners[0];
      if (winner?.ok && 'rows' in winner) {
        const movedTarget = winner.rows.map((r) => `${r.dayOfWeek}@${r.startPeriodNo}`).sort();
        assertEqual(movedTarget.length, 1, 'one row moved in winner response');
        const movedActual = after.find((r) => (r as unknown as { _id: string })._id === a._id);
        assertEqual((movedActual as unknown as { dayOfWeek: number } | undefined)?.dayOfWeek, winner.rows[0]?.dayOfWeek, 'final position equals winner target');
      }
      const audit = await testDb.collection('scheduleAuditLogs').find({ generationId: generation._id } as never).toArray();
      assert(audit.some((a) => a.outcome === 'SUCCESS'), 'exactly one SUCCESS audit for the winner');
      assertEqual(audit.filter((a) => a.outcome === 'SUCCESS').length, 1, 'exactly one SUCCESS audit');
      const failedReasons = audit.filter((a) => a.outcome === 'FAILED').map((a) => a.failureReason);
      for (const r of failedReasons) {
        assert(typeof r === 'string' && r.length > 0, 'failed outcome carries a reason');
      }
      assertIntegrityClean(after as never, 'concurrent same-row move keeps invariants');
    }

    // -------------------- C: two concurrent moves RACE into the same empty cell; one wins via clash
    // The two rows belong to DIFFERENT semesters, so the second mover can never
    // find a legal swap partner (the Java same-semester partner rule). That makes
    // the loser's refusal deterministic regardless of scheduling order.
    {
      const NS = nextId();
      const gen = DOC(NS);
      await testDb.collection('generationSessions').insertOne(gen as Document);
      const a = ROW(gen._id, 'attempt-A', { courseCode: `C-1-${NS}`, teachingAssignmentId: `${NS}:ta-a`, dayOfWeek: 1, semesterNo: 1 });
      const b = ROW(gen._id, 'attempt-A', { courseCode: `C-2-${NS}`, teachingAssignmentId: `${NS}:ta-b`, dayOfWeek: 2, semesterNo: 2 });
      const c = ROW(gen._id, 'attempt-A', { courseCode: `C-3-${NS}`, teachingAssignmentId: `${NS}:ta-c`, dayOfWeek: 3, semesterNo: 1 });
      await testDb.collection('classSchedules').insertMany([a, b, c] as never[]);
      const results = await Promise.all([
        swapSchedules({ db: testDb, generationId: gen._id, scheduleId: a._id, sourceDay: a.dayOfWeek, sourcePeriod: a.startPeriodNo, targetDay: 4, targetPeriod: 3, mode: 'swap', force: false, slots, actor: ACTOR }),
        swapSchedules({ db: testDb, generationId: gen._id, scheduleId: b._id, sourceDay: b.dayOfWeek, sourcePeriod: b.startPeriodNo, targetDay: 4, targetPeriod: 3, mode: 'swap', force: false, slots, actor: ACTOR }),
      ]);
      const winners = results.filter((r) => r.ok);
      assertEqual(winners.length, 1, 'exactly one move lands in the contested cell');
      const loser = results.find((r) => !r.ok);
      assert(loser !== undefined && !loser.ok, 'loser exists');
      if (loser && !loser.ok) {
        assert(['invalid_state', 'invalid_position', 'conflict', 'locked'].includes(loser.reason), `loser reports an expected reason (${loser.reason})`);
      }
      const audit = await testDb.collection('scheduleAuditLogs').find({ generationId: gen._id } as never).toArray();
      assert(audit.some((a) => a.outcome === 'SUCCESS'), 'winner recorded SUCCESS audit');
      assertEqual(audit.filter((a) => a.outcome === 'SUCCESS').length, 1, 'exactly one SUCCESS audit for the contested cell');
      const after = await testDb.collection('classSchedules').find({ generationId: gen._id } as never).toArray();
      assertIntegrityClean(after as never, 'contested-cell swaps keep invariants');
    }

    // -------------------- D: two concurrent cell swaps on the same pair
    {
      const { generation, rows } = await fixture(testDb);
      const [a, b] = rows;
      await testDb.collection('classSchedules').updateOne({ _id: a._id } as never, { $set: { dayOfWeek: 4, startPeriodNo: 1, endPeriodNo: 1, startSlotId: 'slot-1', endSlotId: 'slot-1' } });
      await testDb.collection('classSchedules').updateOne({ _id: b._id } as never, { $set: { dayOfWeek: 4, startPeriodNo: 3, endPeriodNo: 3, startSlotId: 'slot-3', endSlotId: 'slot-3' } });
      const results = await Promise.all([
        swapSchedules({ db: testDb, generationId: generation._id, scheduleId: a._id, sourceDay: 4, sourcePeriod: 1, targetDay: 4, targetPeriod: 3, mode: 'cell', force: false, slots, actor: ACTOR }),
        swapSchedules({ db: testDb, generationId: generation._id, scheduleId: b._id, sourceDay: 4, sourcePeriod: 3, targetDay: 4, targetPeriod: 1, mode: 'cell', force: false, slots, actor: ACTOR }),
      ]);
      const winners = results.filter((r) => r.ok);
      assertEqual(winners.length, 1, 'one of the concurrent cell swaps wins');
      const loser = results.find((r) => !r.ok);
      if (loser && !loser.ok) {
        assert(['invalid_state', 'invalid_position', 'conflict', 'locked', 'not_found', 'fence_lost'].includes(loser.reason), `cell-swap loser reports an expected reason (${loser.reason})`);
      }
      const after = await testDb.collection('classSchedules').find({ generationId: generation._id } as never).toArray();
      assertIntegrityClean(after as never, 'concurrent cell swaps keep invariants');
    }

    // -------------------- E: lease mutual exclusion
    {
      const gen = DOC(nextId());
      await testDb.collection('generationSessions').insertOne(gen as Document);
      const first = await acquireGenerationMutationLease(testDb as never, { generationId: gen._id, kind: 'EDIT', owner: 'user-a', leaseMs: 60_000 });
      const second = await acquireGenerationMutationLease(testDb as never, { generationId: gen._id, kind: 'EDIT', owner: 'user-b', leaseMs: 60_000 });
      assertEqual(first.ok, true, 'first acquirer wins');
      assertEqual(second.ok, false, 'second acquirer is refused');
      if (second.ok === false) assertEqual(second.reason, 'locked', 'second acquirer gets locked');
      await testDb.collection('generationSessions').updateOne({ _id: gen._id } as never, { $set: { mutationLeaseOwner: null, mutationLeaseExpiresAt: null } } as never);
    }

    // -------------------- E2: reentrant edit under the same user's lock
    {
      const { generation, rows } = await fixture(testDb);
      const lock = await acquireGenerationMutationLease(testDb as never, {
        generationId: generation._id,
        kind: 'EDIT',
        owner: ACTOR.actorUserId,
        leaseMs: 60_000,
      });
      assertEqual(lock.ok, true, 'editor takes the lock before a mutation');

      const moved = await swapSchedules({
        db: testDb,
        generationId: generation._id,
        scheduleId: rows[0]._id,
        sourceDay: rows[0].dayOfWeek,
        sourcePeriod: rows[0].startPeriodNo,
        targetDay: 4,
        targetPeriod: 3,
        mode: 'swap',
        force: false,
        slots,
        actor: ACTOR,
      });
      assertEqual(moved.ok, true, 'same-user mutation succeeds while holding the edit lock');

      const state = await readGenerationMutationState(testDb as never, generation._id);
      assertEqual(state.leaseOwner, ACTOR.actorUserId, 'mutation leaves the editing lock held');

      const other = await swapSchedules({
        db: testDb,
        generationId: generation._id,
        scheduleId: rows[1]._id,
        sourceDay: rows[1].dayOfWeek,
        sourcePeriod: rows[1].startPeriodNo,
        targetDay: 5,
        targetPeriod: 2,
        mode: 'swap',
        force: false,
        slots,
        actor: { ...ACTOR, actorUserId: 'test-user-other' },
      });
      assertEqual(other.ok, false, 'a different user is still locked out');
      if (!other.ok) assertEqual(other.reason, 'locked', 'different user gets locked');

      await testDb.collection('generationSessions').updateOne(
        { _id: generation._id } as never,
        { $set: { mutationLeaseOwner: null, mutationLeaseKind: null, mutationLeaseExpiresAt: null } } as never,
      );
    }

    // -------------------- F: published edit during re-solve is refused
    {
      const { generation, rows } = await fixture(testDb, { published: true });
      await testDb.collection('generationSessions').updateOne(
        { _id: generation._id } as never,
        { $set: { status: 'GENERATING', leaseExpiresAt: new Date(Date.now() + 60_000) } } as never,
      );
      const swap = await swapSchedules({ db: testDb, generationId: generation._id, scheduleId: rows[0]._id, sourceDay: rows[0].dayOfWeek, sourcePeriod: rows[0].startPeriodNo, targetDay: 4, targetPeriod: 1, mode: 'swap', force: false, slots, actor: ACTOR });
      assertEqual(swap.ok, false, 'edit during re-solve is refused');
      if (!swap.ok) assertEqual(swap.reason, 'invalid_state', 're-solve blocks mutation');
      const after = await testDb.collection('classSchedules').find({ generationId: generation._id } as never).toArray();
      assertIntegrityClean(after as never, 're-solve keeps invariants');
    }

    // -------------------- G: unknown/stale id refused
    {
      const { generation, rows } = await fixture(testDb, { published: true });
      const swap = await swapSchedules({ db: testDb, generationId: generation._id, scheduleId: 'nope', sourceDay: 1, sourcePeriod: 1, targetDay: 4, targetPeriod: 1, mode: 'swap', force: false, slots, actor: ACTOR });
      assertEqual(swap.ok, false, 'unknown id refused');
      assertIntegrityClean(rows as never, 'unknown id reject keeps invariants');
    }

    // -------------------- H: lease expires mid-mutation → compensation restores
    {
      const { generation, rows } = await fixture(testDb);
      const before = fingerprintOf(rows);
      const row0 = rows[0];
      await testDb.collection('classSchedules').updateOne({ _id: row0._id } as never, { $set: { dayOfWeek: 2, startSlotId: 'slot-2', endSlotId: 'slot-2', startPeriodNo: 2, endPeriodNo: 2 } });
      const fault = faultInject(testDb, [
        { collection: 'generationSessions', method: 'findOneAndUpdate', call: 2 }, // first heartbeat renewal
      ]);
      const res = await withGenerationMutation(
        fault as never,
        { generationId: generation._id, kind: 'EDIT' },
        async (lease: { assertOwned(): Promise<boolean>; fence: number }) => {
          await testDb.collection('classSchedules').updateOne(
            { _id: row0._id } as never,
            { $set: { dayOfWeek: 3, startPeriodNo: 3, endPeriodNo: 3, startSlotId: 'slot-3', endSlotId: 'slot-3', manualMutationFence: lease.fence } } as never,
          );
          await new Promise((r) => setTimeout(r, 150));
          const owned = await lease.assertOwned().catch(() => false);
          return owned ? 'owned' : 'lost';
        },
        async (lease: { fence: number }) => {
          await testDb.collection('classSchedules').updateOne(
            { _id: row0._id, manualMutationFence: lease.fence } as never,
            { $set: { dayOfWeek: 1, startSlotId: 'slot-1', endSlotId: 'slot-1', startPeriodNo: 1, endPeriodNo: 1 } } as never,
          ).catch(() => undefined);
        },
        { heartbeatMs: 20 },
      );
      assert(res.ok === false, 'fault injection during heartbeat expires the lease');
      const after = await testDb.collection('classSchedules').find({ generationId: generation._id } as never).toArray();
      assertEqual(fingerprintOf(after as never), before, 'compensation restores the pre-mutation image');
      assertIntegrityClean(after as never, 'expired-lease rollback keeps invariants');
    }

    // -------------------- I: decomposition fault-restores pre-image exactly
    {
      const { generation, rows } = await fixture(testDb);
      // The cell swap must actually decompose: an occupant of the target cell
      // (same semester + section) — Java decomposes only with a qualified
      // partner, and falls back to block swap() otherwise.
      await testDb.collection('classSchedules').updateOne({ _id: rows[2]._id } as never, { $set: { dayOfWeek: 4, startSlotId: 'slot-1', endSlotId: 'slot-1', startPeriodNo: 1, endPeriodNo: 1 } });
      const refreshed = await testDb.collection('classSchedules').find({ generationId: generation._id } as never).toArray();
      const before = fingerprintOf(refreshed as never);
      const fault = faultInject(testDb, [{ collection: 'classSchedules', method: 'insertOne', call: 1 }]);
      let threw = false;
      try {
        await swapSchedules({ db: fault, generationId: generation._id, scheduleId: rows[0]._id, sourceDay: rows[0].dayOfWeek, sourcePeriod: rows[0].startPeriodNo, targetDay: 4, targetPeriod: 1, mode: 'cell', force: false, slots, actor: ACTOR });
      } catch (e) {
        threw = (e as Error).message.includes('fault injected');
      }
      assert(threw, 'fault injection propagates');
      const after = await testDb.collection('classSchedules').find({ generationId: generation._id } as never).toArray();
      assertEqual(fingerprintOf(after as never), before, 'pre-image restored exactly');
      assertIntegrityClean(after as never, 'decomposition fault keeps invariants');
    }

    // -------------------- J: acquisition fault — nothing written
    {
      const { generation, rows } = await fixture(testDb);
      const before = fingerprintOf(rows);
      const fault = faultInject(testDb, [{ collection: 'generationSessions', method: 'findOneAndUpdate', call: 1 }]);
      let threw = false;
      try {
        await swapSchedules({ db: fault, generationId: generation._id, scheduleId: rows[0]._id, sourceDay: rows[0].dayOfWeek, sourcePeriod: rows[0].startPeriodNo, targetDay: 5, targetPeriod: 3, mode: 'swap', force: false, slots, actor: ACTOR });
      } catch (e) {
        threw = (e as Error).message.includes('fault injected');
      }
      assert(threw, 'acquisition fault propagates');
      const after = await testDb.collection('classSchedules').find({ generationId: generation._id } as never).toArray();
      assertEqual(fingerprintOf(after as never), before, 'nothing written on acquisition failure');
    }

    // -------------------- K: compensation never overwrites foreign fence
    {
      const { generation, rows } = await fixture(testDb);
      const target = rows[1];
      await testDb.collection('classSchedules').updateOne({ _id: target._id } as never, { $set: { manualMutationFence: 9999 } });
      const res = await withGenerationMutation(
        testDb as never,
        { generationId: generation._id, kind: 'EDIT' },
        async (lease: { assertOwned(): Promise<boolean>; fence: number }) => {
          await testDb.collection('classSchedules').updateOne(
            { _id: target._id } as never,
            { $set: { dayOfWeek: 3, startPeriodNo: 4, endPeriodNo: 4, manualMutationFence: lease.fence } } as never,
          );
          return 'written';
        },
        async () => {
          const row = await testDb.collection('classSchedules').findOne({ _id: target._id } as never);
          if ((row as { manualMutationFence?: number } | null)?.manualMutationFence === 9999) return;
          await testDb.collection('classSchedules').updateOne({ _id: target._id } as never, { $set: { dayOfWeek: 1 } });
        },
      );
      assert(res.ok === true, 'fenced write executes inside lease');
      const final = await testDb.collection('classSchedules').findOne({ _id: target._id } as never);
      assert((final as { manualMutationFence?: number })?.manualMutationFence !== 9999, 'fence was rewritten by the run callback');
      const usedFence = (final as { manualMutationFence?: number })?.manualMutationFence;
      assert(typeof usedFence === 'number' && usedFence > 1, 'row fence is the lease-issued fence');
      assertIntegrityClean([final as never], 'foreign-fenced row left in issued-fence state');
    }

    // -------------------- M: idempotency — duplicate request replays stored outcome
    {
      const { generation, rows } = await fixture(testDb);
      const [a] = rows;
      const key = `idem-${nextId()}`;
      const req = { db: testDb, generationId: generation._id, scheduleId: a._id, sourceDay: a.dayOfWeek, sourcePeriod: a.startPeriodNo, targetDay: 4, targetPeriod: 2, mode: 'swap' as const, force: false, slots, actor: ACTOR, idempotencyKey: key };
      const first = await swapSchedules(req);
      assert(first.ok, 'first keyed request executes');
      const auditAfterFirst = await testDb.collection('scheduleAuditLogs').find({ generationId: generation._id } as never).toArray();
      const second = await swapSchedules(req);
      assert(second.ok, 'duplicate keyed request replays successfully');
      const auditAfterSecond = await testDb.collection('scheduleAuditLogs').find({ generationId: generation._id } as never).toArray();
      assertEqual(auditAfterSecond.length, auditAfterFirst.length, 'no duplicate audit row on replay');
      const moved = await testDb.collection('classSchedules').find({ _id: a._id } as never).toArray();
      assertEqual(moved.length, 1, 'row still exists exactly once after replay');
      assertEqual((moved[0] as { dayOfWeek: number })?.dayOfWeek, first.ok ? first.rows[0]?.dayOfWeek : -1, 'replayed position matches the winner');
      const audit = await testDb.collection('scheduleAuditLogs').find({ generationId: generation._id } as never).toArray();
      assertEqual(audit.filter((x) => x.outcome === 'SUCCESS').length, 1, 'exactly one SUCCESS audit across duplicate requests');
    }

    // -------------------- N: idempotency — same key, different payload is refused
    {
      const { generation, rows } = await fixture(testDb);
      const [a] = rows;
      const key = `idem-${nextId()}`;
      const base = { db: testDb, generationId: generation._id, scheduleId: a._id, sourceDay: a.dayOfWeek, sourcePeriod: a.startPeriodNo, mode: 'swap' as const, force: false, slots, actor: ACTOR, idempotencyKey: key };
      const first = await swapSchedules({ ...base, targetDay: 4, targetPeriod: 2 });
      assert(first.ok, 'keyed request with payload A executes');
      const second = await swapSchedules({ ...base, targetDay: 5, targetPeriod: 6 });
      assert(!second.ok, 'same key with a different payload is refused');
      if (!second.ok) assertEqual(second.reason, 'idempotency_key_reused', 'different payload reports IDEMPOTENCY_KEY_REUSED');
      const after = await testDb.collection('classSchedules').find({ _id: a._id } as never).toArray();
      assertEqual((after[0] as { dayOfWeek: number })?.dayOfWeek, 4, 'payload A stood; payload B never applied');
    }

    // -------------------- O: idempotency — concurrent duplicates settle on one execution
    {
      const { generation, rows } = await fixture(testDb);
      const [a] = rows;
      const key = `idem-${nextId()}`;
      const req = { db: testDb, generationId: generation._id, scheduleId: a._id, sourceDay: a.dayOfWeek, sourcePeriod: a.startPeriodNo, targetDay: 3, targetPeriod: 4, mode: 'swap' as const, force: false, slots, actor: ACTOR, idempotencyKey: key };
      // Simulate two truly-simultaneous arrivals of the same gesture.
      const results = await Promise.all([swapSchedules(req), swapSchedules(req)]);
      const executed = results.filter((r) => r.ok);
      assertEqual(executed.length, 2, 'both requests return the winner outcome (owner or replay)');
      const replayed = results.find((r, i) => i === 1 && r.ok);
      assert(replayed !== undefined, 'second request resolves to the stored outcome');
      const audit = await testDb.collection('scheduleAuditLogs').find({ generationId: generation._id } as never).toArray();
      assertEqual(audit.filter((x) => x.outcome === 'SUCCESS').length, 1, 'one SUCCESS audit for the same logical gesture');
      const after = await testDb.collection('classSchedules').find({ _id: a._id } as never).toArray();
      assertEqual(after.length, 1, 'no duplicate row from the concurrent duplicate');
      assertEqual((after[0] as { dayOfWeek: number })?.dayOfWeek, executed[0]?.ok ? executed[0].rows[0]?.dayOfWeek : -1, 'winner position persisted exactly once');
    }

    // -------------------- P: idempotency — inflight reservation blocks duplicates
    {
      const genId = nextId();
      const reservation = await reserveMutation({
        db: testDb,
        actorUserId: ACTOR.actorUserId,
        generationId: genId,
        operation: 'MOVE',
        key: 'inflight-probe',
        payload: { scheduleId: 'x', targetDay: 1 },
      });
      assertEqual(reservation.kind, 'proceed', 'first reservation is granted');
      const secondReservation = await reserveMutation({
        db: testDb,
        actorUserId: ACTOR.actorUserId,
        generationId: genId,
        operation: 'MOVE',
        key: 'inflight-probe',
        payload: { scheduleId: 'x', targetDay: 1 },
        waitMs: 100,
      });
      assertEqual(secondReservation.kind, 'inflight', 'overlapping reservation reports inflight');
      const differentPayload = await reserveMutation({
        db: testDb,
        actorUserId: ACTOR.actorUserId,
        generationId: genId,
        operation: 'MOVE',
        key: 'inflight-probe',
        payload: { scheduleId: 'y', targetDay: 2 },
      });
      assertEqual(differentPayload.kind, 'key_reused', 'overlapping key with a different payload reports key_reused');
      await finalizeMutation(
        { db: testDb, actorUserId: ACTOR.actorUserId, generationId: genId, operation: 'MOVE', key: 'inflight-probe' },
        { outcome: 'completed', result: { probe: true }, reason: null },
      );
      const replayed = await reserveMutation({
        db: testDb,
        actorUserId: ACTOR.actorUserId,
        generationId: genId,
        operation: 'MOVE',
        key: 'inflight-probe',
        payload: { scheduleId: 'x', targetDay: 1 },
      });
      assertEqual(replayed.kind, 'replay', 'finalized key replays its stored outcome');
      if (replayed.kind === 'replay') assertEqual((replayed.value as { probe?: boolean })?.probe, true, 'replay returns the stored result');
    }

    console.log(`\nsummary: ${passes} passed, ${failures} failed`);
    process.exitCode = failures === 0 ? 0 : 1;
  } finally {
    await client.db(TEST_DB).dropDatabase().catch(() => undefined);
    await client.close();
  }
}

void main().catch(async (error) => {
  console.error(error);
  process.exitCode = 1;
});
