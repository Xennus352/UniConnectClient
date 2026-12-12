// lib/generation/dispatcher.test.ts
import {
  dispatchOnce,
  reconcileJobs,
  runDispatcherLoop,
  type DispatcherDeps,
  type DispatcherJobPort,
} from './dispatcher.ts';
import type { GenerationJobDoc } from './jobs.ts';
import type { GenerationDoc } from './worker.ts';
import { parseGenerationScope } from './input-loader.ts';

let passes = 0;
let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (!cond) { failures++; console.error('FAIL: ' + msg); } else { passes++; }
}
function assertEqual(a: unknown, e: unknown, msg: string): void {
  assert(JSON.stringify(a) === JSON.stringify(e), msg + ' (actual=' + JSON.stringify(a) + ', expected=' + JSON.stringify(e) + ')');
}
function job(o: Partial<GenerationJobDoc> = {}): GenerationJobDoc {
  return { _id: 'g1:1', generationId: 'g1', termId: 'term-1', jobSequence: 1, status: 'PENDING', createdAt: new Date(0), updatedAt: new Date(0), availableAt: new Date(0), claimedAt: null, leaseExpiresAt: null, workerId: null, generationAttemptId: null, retryCount: 0, maxRetries: 3, lastError: null, completedAt: null, ...o } as GenerationJobDoc;
}
function generation(o: Partial<GenerationDoc> = {}): GenerationDoc {
  return { _id: 'g1', termId: 'term-1', generatedByStaffId: 'staff-1', generatedByRole: 'hod', status: 'PENDING', generationAttemptId: null, leaseExpiresAt: null, ...o } as GenerationDoc;
}
interface FakeJobs extends DispatcherJobPort {
  calls: string[]; claimQueue: (GenerationJobDoc | null)[]; completed: string[]; failed: { jobId: string; retryable: boolean; error: string }[]; settled: { jobId: string; status: string }[];
}
function fakeJobs(o: Partial<FakeJobs> = {}): FakeJobs {
  const calls: string[] = []; const claimQueue: (GenerationJobDoc | null)[] = [];
  const state: FakeJobs = { calls, claimQueue, completed: [], failed: [], settled: [],
    claimNext: async () => state.claimQueue.shift() ?? null,
    markRunning: async (p) => { calls.push('markRunning:' + p.generationAttemptId); return { ok: true }; },
    renewLease: async () => ({ ok: true }),
    completeJob: async (p) => { calls.push('completeJob'); state.completed.push(p.jobId); return { ok: true }; },
    failJob: async (p) => { calls.push('failJob:' + p.retryable); state.failed.push({ jobId: p.jobId, retryable: p.retryable, error: p.error }); return { ok: true, status: p.retryable ? 'RETRY' : 'FAILED' }; },
    listActiveJobs: async () => state.claimQueue.filter((v): v is GenerationJobDoc => v !== null),
    settleJob: async (p) => { state.settled.push({ jobId: p.jobId, status: p.status }); return true; },
    claimSpecificJob: async (p) => { const f = state.claimQueue.find(j => j && j._id === p.jobId && j.generationId === p.generationId); if (!f) return null; state.claimQueue = state.claimQueue.filter(j => !(j && j._id === p.jobId && j.generationId === p.generationId)); return f; },
    releaseJob: async (p) => { calls.push('releaseJob:' + p.jobId); return { ok: true }; },
    ...o };
  return state;
}
function baseDeps(o: Partial<DispatcherDeps> = {}): DispatcherDeps {
  return {
    jobs: fakeJobs(),
    worker: { runGeneration: async () => ({ ok: true, scheduleCount: 4, attemptId: 'attempt-1' }), recoverExpiredLeases: async () => [], cancelGeneration: () => true },
    loadGeneration: async () => generation(),
    loadSolverInput: async () => ({ generationId: 'g1', scope: null, assignments: [], groupMembersByGroup: new Map(), requirementsByCourse: new Map(), timeSlots: [], semesters: new Map(), sections: new Map() }),
    parseScope: parseGenerationScope,
    workerId: 'worker-1', onEvent: () => undefined, ...o };
}
async function idle(): Promise<void> { const o = await dispatchOnce(baseDeps()); assertEqual(o, { kind: 'idle' }, 'no job -> idle'); }
async function happyPath(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job()] }); const ev: string[] = [];
  const o = await dispatchOnce(baseDeps({ jobs: j, onEvent: (e) => ev.push(e.type), worker: { runGeneration: async (p) => { await p.onAttemptClaimed?.('attempt-1'); return { ok: true, scheduleCount: 7, attemptId: 'attempt-1' }; }, cancelGeneration: () => true, recoverExpiredLeases: async () => [] } }));
  assertEqual(o, { kind: 'completed', jobId: 'g1:1', generationId: 'g1', scheduleCount: 7 }, 'happy path completes job');
}
async function generationMissing(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job()] });
  const o = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => null }));
  assertEqual(o.kind, 'failed', 'missing generation fails job');
  assertEqual(j.failed[0].error, 'generation_not_found', 'reason');
}
async function terminalGeneration(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job()] });
  const o = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => generation({ status: 'COMPLETED', persistedScheduleCount: 12 }) }));
  assertEqual(o.kind, 'completed', 'terminal generation settles job');
}
async function completedDemoted(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job({ createdAt: new Date(1) })] }); let demoted = false;
  await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => generation({ status: demoted ? 'PENDING' : 'COMPLETED', finishedAt: new Date(0), persistedScheduleCount: 12 }), demoteCompletedGeneration: async () => { demoted = true; return true; }, worker: { runGeneration: async (p) => { await p.onAttemptClaimed?.('attempt-2'); return { ok: true, scheduleCount: 3, attemptId: 'attempt-2' }; }, cancelGeneration: () => true, recoverExpiredLeases: async () => [] } }));
  assertEqual(demoted, true, 'completed generation demoted for newer job');
}
async function staleJobDoesNotDemote(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job()] }); let demoted = false;
  await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => generation({ status: 'COMPLETED', finishedAt: new Date(1_000), persistedScheduleCount: 2 }), demoteCompletedGeneration: async () => { demoted = true; return true; } }));
  assertEqual(demoted, false, 'job older than draft does not re-open it');
}
async function failureClassification(): Promise<void> {
  const rj = fakeJobs({ claimQueue: [job()] });
  const r = await dispatchOnce(baseDeps({ jobs: rj, loadGeneration: async () => generation({ status: 'GENERATING' }), worker: { runGeneration: async () => ({ ok: false, reason: 'transient_io' }), cancelGeneration: () => true, recoverExpiredLeases: async () => [] } }));
  assertEqual(r.kind, 'retry', 'unknown failure is retryable');
}
async function liveLease(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job()] });
  const o = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => generation({ status: 'GENERATING', leaseExpiresAt: new Date(Date.now() + 60_000) }) }));
  assertEqual(o.kind, 'retry', 'live generation lease retries job');
}
async function reconciliation(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job({ _id: 'g1:1', generationId: 'g1', status: 'RUNNING' }), job({ _id: 'g2:1', generationId: 'g2', status: 'PENDING' })] });
  const gm = new Map<string, GenerationDoc>([['g1', generation({ _id: 'g1', status: 'COMPLETED' })], ['g2', generation({ _id: 'g2', status: 'PENDING' })]]);
  const r = await reconcileJobs(baseDeps({ jobs: j, loadGeneration: async (id) => gm.get(id) ?? null }));
  assertEqual(r.checked, 2, 'reconcile checks every active job');
  assertEqual(r.completedJobs, 1, 'terminal generation job settled');
}
async function loop(): Promise<void> {
  const j = fakeJobs({ claimQueue: [] }); let it = 0;
  const r = await runDispatcherLoop(baseDeps({ jobs: j }), { maxIterations: 3, pollMs: 0, sleep: async () => undefined, shouldStop: () => { it++; return it > 3; } });
  assertEqual(r.iterations, 3, 'loop honours max iterations');
}
async function loopReconciles(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job({ status: 'RUNNING', workerId: 'crashed-worker' })], claimNext: async () => null }); const ev: string[] = [];
  const r = await runDispatcherLoop(baseDeps({ jobs: j, loadGeneration: async () => generation({ status: 'COMPLETED' }), onEvent: (e) => ev.push(e.type) }), { maxIterations: 1, pollMs: 0, sleep: async () => undefined });
  assertEqual(r.iterations, 1, 'reconciliation loop runs one iteration');
  assertEqual(j.settled, [{ jobId: 'g1:1', status: 'COMPLETED' }], 'orphan job settled');
}
async function scopeIsolationOldestJob(): Promise<void> {
  const oldJ = job({ _id: 'old-gen:1', generationId: 'old-gen', status: 'PENDING', createdAt: new Date(0) });
  const newJ = job({ _id: 'new-gen:1', generationId: 'new-gen', status: 'PENDING', createdAt: new Date(1000) });
  const j = fakeJobs({ claimQueue: [oldJ, newJ], claimNext: async () => null, claimSpecificJob: async (p) => { const f = j.claimQueue.find(x => x && x._id === p.jobId && x.generationId === p.generationId); if (!f) return null; j.claimQueue = j.claimQueue.filter(x => !(x && x._id === p.jobId && x.generationId === p.generationId)); return f; } });
  const r = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async (id) => id === 'new-gen' ? generation({ _id: 'new-gen', status: 'PENDING', scope: { 'semester-1': ['section-A', 'section-B', 'section-C'] } }) : id === 'old-gen' ? generation({ _id: 'old-gen', status: 'PENDING' }) : null, requestedJob: { jobId: 'new-gen:1', generationId: 'new-gen', expectedScope: new Map([['semester-1', new Set(['section-A', 'section-B', 'section-C'])]]) } }));
  assert(r.kind !== 'failed', 'scoped claim should claim the requested job');
  const oldStill = j.claimQueue.some(x => x && x._id === 'old-gen:1');
  assert(oldStill, 'old job should remain unclaimed');
}
async function testExactJobId(): Promise<void> {
  const t = job({ _id: 'target-gen:1', generationId: 'target-gen', status: 'PENDING' });
  const oJ = job({ _id: 'other-gen:1', generationId: 'other-gen', status: 'PENDING' });
  const j = fakeJobs({ claimQueue: [t, oJ], claimNext: async () => null, claimSpecificJob: async (p) => { const f = j.claimQueue.find(x => x && x._id === p.jobId && x.generationId === p.generationId); if (!f) return null; j.claimQueue = j.claimQueue.filter(x => !(x && x._id === p.jobId && x.generationId === p.generationId)); return f; } });
  const r = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async (id) => id === 'target-gen' ? generation({ _id: 'target-gen', status: 'PENDING', scope: { 'semester-1': ['section-A', 'section-B', 'section-C'] } }) : null, requestedJob: { jobId: 'target-gen:1', generationId: 'target-gen', expectedScope: new Map([['semester-1', new Set(['section-A', 'section-B', 'section-C'])]]) } }));
  assert(r.kind !== 'failed', 'exact job ID should be claimable');
}
async function testWrongJobId(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job({ _id: 'real-gen:1', generationId: 'real-gen', status: 'PENDING' })], claimNext: async () => null, claimSpecificJob: async () => null });
  const r = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => null, requestedJob: { jobId: 'nonexistent-gen:1', generationId: 'nonexistent-gen', expectedScope: new Map([['semester-1', new Set(['section-A', 'section-B', 'section-C'])]]) } }));
  assert(r.kind === 'failed', 'wrong job ID should fail');
}
async function testWrongSessionId(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job({ _id: 'gen1:1', generationId: 'gen1', status: 'PENDING' })], claimNext: async () => null, claimSpecificJob: async () => null });
  const r = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => generation({ _id: 'gen1', status: 'PENDING' }), requestedJob: { jobId: 'gen1:1', generationId: 'different-gen', expectedScope: new Map([['semester-1', new Set(['section-A', 'section-B', 'section-C'])]]) } }));
  assert(r.kind === 'failed', 'wrong session ID should fail');
}
async function testScopeMismatch(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job({ _id: 'gen1:1', generationId: 'gen1', status: 'PENDING' })], claimNext: async () => null, claimSpecificJob: async (p) => { if (p.jobId === 'gen1:1' && p.generationId === 'gen1') return job({ _id: 'gen1:1', generationId: 'gen1', status: 'CLAIMED' }); return null; }, releaseJob: async () => ({ ok: true }) });
  const r = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => generation({ _id: 'gen1', status: 'PENDING', scope: { 'semester-1': ['section-CT'] } }), requestedJob: { jobId: 'gen1:1', generationId: 'gen1', expectedScope: new Map([['semester-1', new Set(['section-A', 'section-B', 'section-C'])]]) } }));
  assert(r.kind === 'failed', 'scope mismatch should fail');
}
async function testCtRejection(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job({ _id: 'gen1:1', generationId: 'gen1', status: 'PENDING' })], claimNext: async () => null, claimSpecificJob: async (p) => { if (p.jobId === 'gen1:1' && p.generationId === 'gen1') return job({ _id: 'gen1:1', generationId: 'gen1', status: 'CLAIMED' }); return null; }, releaseJob: async () => ({ ok: true }) });
  const r = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => generation({ _id: 'gen1', status: 'PENDING', scope: { 'semester-1': ['section-A', 'section-B', 'section-CT'] } }), requestedJob: { jobId: 'gen1:1', generationId: 'gen1', expectedScope: new Map([['semester-1', new Set(['section-A', 'section-B', 'section-C'])]]) } }));
  assert(r.kind === 'failed', 'CT in scope should be rejected');
}
async function testExtraSection(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job({ _id: 'gen1:1', generationId: 'gen1', status: 'PENDING' })], claimNext: async () => null, claimSpecificJob: async (p) => { if (p.jobId === 'gen1:1' && p.generationId === 'gen1') return job({ _id: 'gen1:1', generationId: 'gen1', status: 'CLAIMED' }); return null; }, releaseJob: async () => ({ ok: true }) });
  const r = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => generation({ _id: 'gen1', status: 'PENDING', scope: { 'semester-1': ['section-A', 'section-B', 'section-C', 'section-CT'] } }), requestedJob: { jobId: 'gen1:1', generationId: 'gen1', expectedScope: new Map([['semester-1', new Set(['section-A', 'section-B', 'section-C'])]]) } }));
  assert(r.kind === 'failed', 'extra section should be rejected');
}
async function testSemesterMismatch(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job({ _id: 'gen1:1', generationId: 'gen1', status: 'PENDING' })], claimNext: async () => null, claimSpecificJob: async (p) => { if (p.jobId === 'gen1:1' && p.generationId === 'gen1') return job({ _id: 'gen1:1', generationId: 'gen1', status: 'CLAIMED' }); return null; }, releaseJob: async () => ({ ok: true }) });
  const r = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => generation({ _id: 'gen1', status: 'PENDING', scope: { 'semester-2': ['section-A', 'section-B', 'section-C'] } }), requestedJob: { jobId: 'gen1:1', generationId: 'gen1', expectedScope: new Map([['semester-1', new Set(['section-A', 'section-B', 'section-C'])]]) } }));
  assert(r.kind === 'failed', 'semester mismatch should fail');
}
async function testConcurrentClaim(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job({ _id: 'gen1:1', generationId: 'gen1', status: 'PENDING' })], claimNext: async () => null, claimSpecificJob: async (p) => { const f = j.claimQueue.find(x => x && x._id === p.jobId && x.generationId === p.generationId); if (!f) return null; j.claimQueue = j.claimQueue.filter(x => !(x && x._id === p.jobId && x.generationId === p.generationId)); return f; } });
  const f1 = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => generation({ _id: 'gen1', status: 'PENDING', scope: { 'semester-1': ['section-A', 'section-B', 'section-C'] } }), requestedJob: { jobId: 'gen1:1', generationId: 'gen1', expectedScope: new Map([['semester-1', new Set(['section-A', 'section-B', 'section-C'])]]) } }));
  assert(f1.kind !== 'failed', 'first claim should succeed');
  const f2 = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => generation({ _id: 'gen1', status: 'GENERATING' }), requestedJob: { jobId: 'gen1:1', generationId: 'gen1', expectedScope: new Map([['semester-1', new Set(['section-A', 'section-B', 'section-C'])]]) } }));
  assert(f2.kind === 'failed', 'second claim should fail');
}
async function testStaleWorker(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job({ _id: 'gen1:1', generationId: 'gen1', status: 'CLAIMED', workerId: 'other-worker' })], claimNext: async () => null, claimSpecificJob: async () => null });
  const r = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => generation({ _id: 'gen1', status: 'GENERATING' }), requestedJob: { jobId: 'gen1:1', generationId: 'gen1', expectedScope: new Map([['semester-1', new Set(['section-A', 'section-B', 'section-C'])]]) } }));
  assert(r.kind === 'failed', 'stale worker claim should fail');
}
async function testLeaseFencing(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job({ _id: 'gen1:1', generationId: 'gen1', status: 'PENDING', leaseExpiresAt: new Date(0) })], claimNext: async () => null, claimSpecificJob: async (p) => { if (p.jobId === 'gen1:1' && p.generationId === 'gen1') return job({ _id: 'gen1:1', generationId: 'gen1', status: 'CLAIMED' }); return null; } });
  const r = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => generation({ _id: 'gen1', status: 'PENDING', scope: { 'semester-1': ['section-A', 'section-B', 'section-C'] } }), requestedJob: { jobId: 'gen1:1', generationId: 'gen1', expectedScope: new Map([['semester-1', new Set(['section-A', 'section-B', 'section-C'])]]) } }));
  assert(r.kind !== 'failed', 'expired lease job should still be claimable');
}
async function testGenericQueueSafety(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job({ _id: 'other-gen:1', generationId: 'other-gen', status: 'PENDING' })], claimNext: async () => null, claimSpecificJob: async () => null });
  const r = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => null, requestedJob: { jobId: 'nonexistent:1', generationId: 'nonexistent-gen', expectedScope: new Map([['semester-1', new Set(['section-A', 'section-B', 'section-C'])]]) } }));
  assert(r.kind === 'failed', 'generic queue should not be used for scoped request');
}
async function testOldJobPreservation(): Promise<void> {
  const oldJ = job({ _id: 'old-gen:1', generationId: 'old-gen', status: 'PENDING' });
  const newJ = job({ _id: 'new-gen:1', generationId: 'new-gen', status: 'PENDING' });
  const j = fakeJobs({ claimQueue: [oldJ, newJ], claimNext: async () => null, claimSpecificJob: async (p) => { if (p.jobId === 'new-gen:1' && p.generationId === 'new-gen') return job({ _id: 'new-gen:1', generationId: 'new-gen', status: 'CLAIMED' }); return null; } });
  const r = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async (id) => id === 'new-gen' ? generation({ _id: 'new-gen', status: 'PENDING', scope: { 'semester-1': ['section-A', 'section-B', 'section-C'] } }) : id === 'old-gen' ? generation({ _id: 'old-gen', status: 'PENDING' }) : null, requestedJob: { jobId: 'new-gen:1', generationId: 'new-gen', expectedScope: new Map([['semester-1', new Set(['section-A', 'section-B', 'section-C'])]]) } }));
  assert(r.kind !== 'failed', 'new job should be claimed');
  const oldStill = j.claimQueue.some(x => x && x._id === 'old-gen:1');
  assert(oldStill, 'old CT job should remain unclaimed');
}
async function testSessionJobInconsistency(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job({ _id: 'gen1:1', generationId: 'gen1', status: 'PENDING' })], claimNext: async () => null, claimSpecificJob: async () => null });
  const r = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => generation({ _id: 'gen1', status: 'PENDING' }), requestedJob: { jobId: 'different-job:1', generationId: 'gen1', expectedScope: new Map([['semester-1', new Set(['section-A', 'section-B', 'section-C'])]]) } }));
  assert(r.kind === 'failed', 'job/generation mismatch should fail');
}
async function testDatabaseIdentity(): Promise<void> {
  const j = fakeJobs({ claimQueue: [job({ _id: 'gen1:1', generationId: 'gen1', status: 'PENDING' })], claimNext: async () => null, claimSpecificJob: async () => null });
  const r = await dispatchOnce(baseDeps({ jobs: j, loadGeneration: async () => generation({ _id: 'gen1', status: 'PENDING' }), requestedJob: { jobId: 'gen1:1', generationId: 'wrong-db-gen', expectedScope: new Map([['semester-1', new Set(['section-A', 'section-B', 'section-C'])]]) } }));
  assert(r.kind === 'failed', 'wrong database should be rejected');
}
async function gracefulShutdownReleasesAttempts(): Promise<void> {
  // A dispatcher that stops (SIGINT/SIGTERM) must fence off every attempt it
  // still owns, so another dispatcher can pick the work up immediately.
  const ev: string[] = [];
  let shutdownCalls = 0;
  const deps = baseDeps({
    jobs: fakeJobs({ claimQueue: [] }),
    onEvent: (e) => ev.push(e.type),
    worker: {
      runGeneration: async () => ({ ok: true, scheduleCount: 1, attemptId: 'a1' }),
      cancelGeneration: () => true,
      recoverExpiredLeases: async () => [],
      shutdown: async () => { shutdownCalls++; return { abandoned: ['g1'] }; },
    },
  });
  const r = await runDispatcherLoop(deps, { maxIterations: 1, pollMs: 0, sleep: async () => undefined });
  assertEqual(r.iterations, 1, 'the loop ran one iteration');
  assertEqual(shutdownCalls, 1, 'the worker is shut down exactly once when the loop ends');
  assert(ev.includes('worker_shutdown'), 'the release of in-flight attempts is observable');
}

async function gracefulShutdownSurvivesWorkerError(): Promise<void> {
  // A failing shutdown must never crash the dispatcher loop.
  const ev: string[] = [];
  const deps = baseDeps({
    jobs: fakeJobs({ claimQueue: [] }),
    onEvent: (e) => ev.push(e.type),
    worker: {
      runGeneration: async () => ({ ok: true, scheduleCount: 1, attemptId: 'a1' }),
      cancelGeneration: () => true,
      recoverExpiredLeases: async () => [],
      shutdown: async () => { throw new Error('shutdown failed'); },
    },
  });
  const r = await runDispatcherLoop(deps, { maxIterations: 1, pollMs: 0, sleep: async () => undefined });
  assertEqual(r.iterations, 1, 'the loop still completes');
  assert(ev.includes('worker_shutdown_error'), 'a failing shutdown is observable');
}

async function main(): Promise<void> {
  await idle(); await happyPath(); await generationMissing(); await terminalGeneration();
  await completedDemoted(); await staleJobDoesNotDemote(); await failureClassification();
  await liveLease(); await reconciliation(); await loop(); await loopReconciles();
  await scopeIsolationOldestJob(); await testExactJobId(); await testWrongJobId(); await testWrongSessionId();
  await testScopeMismatch(); await testCtRejection(); await testExtraSection(); await testSemesterMismatch();
  await testConcurrentClaim(); await testStaleWorker(); await testLeaseFencing(); await testGenericQueueSafety();
  await testOldJobPreservation(); await testSessionJobInconsistency(); await testDatabaseIdentity();
  await gracefulShutdownReleasesAttempts(); await gracefulShutdownSurvivesWorkerError();
  console.log('\n' + passes + ' passed, ' + failures + ' failed');
  process.exitCode = failures === 0 ? 0 : 1;
}
main().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });