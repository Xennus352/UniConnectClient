// ============================================================================
// lib/generation/seed-diversity.test.ts
//
// Phase 23 verification suite:
//   1. Seed generation, persistence, legacy one-time assignment, retry reuse
//   2. Reproducibility (same input + same seed -> identical normalized schedule)
//   3. 12-seed in-memory diversity on REAL Midterm [1, 3, 5, 7] data
//   4. Official hard-constraint validation + room allocation on every result
//   5. Pathological seed resilience & deterministic fallback
//
// Safety contract:
//   • Only an isolated test DB (`uniconnect_phase2g_seed_test_*`) is written
//     and dropped in `finally`.
//   • `uniconnect_clone` is opened READ-ONLY to load real Midterm input and
//     fingerprint collection counts before and after.
//
// Run with:
//   npx tsx --env-file=.env.local lib/generation/seed-diversity.test.ts
// ============================================================================

import { MongoClient } from 'mongodb';
import {
  generateCryptoSeed,
  isValidSeed,
  deriveAttemptSeed,
  deriveLegacySeedFromId,
} from './seed.ts';
import {
  compareSchedules,
  computeNormalizedScheduleHash,
  measureSoftQuality,
} from './diversity.ts';
import { MongoGenerationRepository } from './mongo-repository.ts';
import { GenerationWorker, type GenerationDoc, type AttemptScopedScheduleRow } from './worker.ts';
import { loadSolverInput, parseGenerationScope } from './input-loader.ts';
import { allocateRoomsForGeneration, countActiveTheatres } from './room-allocation-service.ts';
import {
  buildScheduleIntegrityContext,
  validateScheduleIntegrity,
} from './schedule-integrity.ts';
import { solveTimetable, type SolverConfig, type Random } from '../timetable/solver.ts';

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

const URI =
  process.env.MONGODB_URI ||
  'mongodb://uniconnect:uniconnect@localhost:27017/?authSource=admin';
const CLONE_DB = 'uniconnect_clone';
const TEST_DB = `uniconnect_phase2g_seed_test_${Date.now().toString(36)}_${Math.random()
  .toString(36)
  .slice(2, 8)}`;
const REF_GEN_ID = 'f9ad88c7-6958-4a56-8f34-5d3015b22ee5';
const BASELINE_ID = '05f0605c-d749-4d69-8477-f58e5b828694';

const FINGERPRINT_COLLECTIONS = [
  'classSchedules',
  'generationSessions',
  'generationJobs',
  'timetableLobbies',
  'teachingAssignments',
  'students',
  'courses',
];

async function fingerprintClone(client: MongoClient): Promise<Record<string, number>> {
  const clone = client.db(CLONE_DB);
  const out: Record<string, number> = {};
  for (const name of FINGERPRINT_COLLECTIONS) {
    out[name] = await clone.collection(name).countDocuments({});
  }
  return out;
}

async function main() {
  const client = new MongoClient(URI);
  await client.connect();
  const cloneDb = client.db(CLONE_DB);
  const testDb = client.db(TEST_DB);

  const fpBefore = await fingerprintClone(client);
  console.log('clone fingerprint before:', JSON.stringify(fpBefore));

  try {
    // -----------------------------------------------------------------------
    // 1. Seed uniqueness, persistence, legacy one-time assignment, retry reuse
    // -----------------------------------------------------------------------
    const generatedSeeds = new Set<number>();
    for (let i = 0; i < 100; i++) {
      const s = generateCryptoSeed();
      assert(isValidSeed(s), `crypto seed #${i} is valid uint32`);
      generatedSeeds.add(s);
    }
    assert(generatedSeeds.size >= 99, `100 crypto seeds are distinct (unique=${generatedSeeds.size})`);

    // Legacy fallback seed from UUIDs never collapses to 0
    const uuidSeeds = [
      'f9ad88c7-6958-4a56-8f34-5d3015b22ee5',
      '005c3f9e-7d6d-4459-b3ee-e7db2c61f41f',
      '5cf18b90-30e3-4cc6-8921-eb1c0afbfad1',
      '770d6518-c71b-4ff3-a998-2e76e594f211',
      '2a6669c3-7f04-49fb-9850-254ce3faeb13',
    ].map(deriveLegacySeedFromId);
    assert(new Set(uuidSeeds).size === 5, 'SHA-256 legacy seed produces 5 distinct seeds for 5 UUIDs');
    assert(uuidSeeds.every((s) => s !== 0 && isValidSeed(s)), 'no UUID seed collapses to 0');

    // Attempt seed derivation produces distinct seeds per attempt index
    const attemptSeeds = [0, 1, 2, 3, 4].map((i) => deriveAttemptSeed(123456789, i));
    assert(new Set(attemptSeeds).size === 5, 'deriveAttemptSeed yields distinct seeds per attempt');
    assertEqual(
      deriveAttemptSeed(123456789, 2),
      attemptSeeds[2],
      'deriveAttemptSeed is deterministic for same (seed, attemptIndex)',
    );

    // Isolated DB persistence & retry reuse test
    const repo = new MongoGenerationRepository(testDb);
    const seedA = generateCryptoSeed();
    const seedB = generateCryptoSeed();
    assert(seedA !== seedB, 'two newly created generations receive distinct seeds');

    const genA: GenerationDoc = {
      _id: 'gen-seed-a',
      termId: 'term-test',
      generatedByStaffId: 'staff-1',
      generatedByRole: 'admin',
      status: 'PENDING',
      randomSeed: seedA,
      generationAttemptId: null,
      leaseExpiresAt: null,
    };
    const genLegacy: GenerationDoc = {
      _id: 'gen-seed-legacy',
      termId: 'term-test',
      generatedByStaffId: 'staff-1',
      generatedByRole: 'admin',
      status: 'PENDING',
      generationAttemptId: null,
      leaseExpiresAt: null,
    };
    await testDb.collection<GenerationDoc>('generationSessions').insertMany([genA, genLegacy]);

    // ensureGenerationSeed never overwrites an already-persisted seed
    const keptA = await repo.ensureGenerationSeed('gen-seed-a', 999999);
    assertEqual(keptA, seedA, 'ensureGenerationSeed preserves existing persisted seed');

    // ensureGenerationSeed assigns a one-time seed for legacy doc & preserves on repeat
    const legacyFirst = await repo.ensureGenerationSeed('gen-seed-legacy', 424242);
    assertEqual(legacyFirst, 424242, 'legacy generation gets one-time persisted seed');
    const legacySecond = await repo.ensureGenerationSeed('gen-seed-legacy', 777777);
    assertEqual(legacySecond, 424242, 'retry on legacy generation reuses first persisted seed');

    // Worker propagates exact persisted seed to solver on first run AND retry
    const seenSeeds: number[] = [];
    const capturingWorker = new GenerationWorker(
      repo,
      {
        run: async (_input, cfg: SolverConfig) => {
          seenSeeds.push(cfg.randomSeed ?? -1);
          return {
            ok: false,
            failureReport: 'simulated retryable failure',
            diagnostics: {
              electiveCombos: 0,
              totalSolveAttempts: 1,
              totalNodes: 0,
              forwardCheckPrunes: 0,
              cacheHits: 0,
              cacheMisses: 0,
              mrvCalls: 0,
              canPlaceCalls: 0,
              maxDepth: 0,
              placements: 0,
              backtracks: 0,
            },
          };
        },
      },
      { leaseMs: 60_000 },
    );

    const minimalInput = {
      generationId: 'gen-seed-a',
      scope: null,
      assignments: [],
      groupMembersByGroup: new Map(),
      requirementsByCourse: new Map(),
      timeSlots: [],
      semesters: new Map(),
      sections: new Map(),
    };
    await capturingWorker.runGeneration({
      generationId: 'gen-seed-a',
      termId: 'term-test',
      scope: null,
      loadSolverInput: async () => minimalInput,
    });
    // Retry the same generation (status is now FAILED, claimable again)
    await capturingWorker.runGeneration({
      generationId: 'gen-seed-a',
      termId: 'term-test',
      scope: null,
      loadSolverInput: async () => minimalInput,
    });
    assertEqual(seenSeeds, [seedA, seedA], 'worker passes identical persisted seed on initial run and retry');

    // -----------------------------------------------------------------------
    // 2. Load REAL Midterm [1, 3, 5, 7] input (READ-ONLY)
    // -----------------------------------------------------------------------
    const refGenDoc = await cloneDb.collection('generationSessions').findOne({ _id: REF_GEN_ID });
    assert(Boolean(refGenDoc), 'reference Midterm generation A exists in uniconnect_clone');
    const scope = parseGenerationScope(refGenDoc!.scope ?? refGenDoc!.scopeJson ?? null);
    const realInput = await loadSolverInput(cloneDb, {
      generationId: 'phase23-in-memory',
      termId: refGenDoc!.termId,
      scope,
    });
    const theatreCapacity = await countActiveTheatres(cloneDb);
    const integrityContext = buildScheduleIntegrityContext(realInput);

    // Load published baseline schedules as optional novelty reference (read-only)
    const baselineDoc = await cloneDb.collection('generationSessions').findOne({ _id: BASELINE_ID });
    const baselineFilter = baselineDoc?.generationAttemptId
      ? { generationId: BASELINE_ID, generationAttemptId: baselineDoc.generationAttemptId }
      : { generationId: BASELINE_ID };
    const baselineRows = (await cloneDb
      .collection('classSchedules')
      .find(baselineFilter)
      .toArray()) as unknown as AttemptScopedScheduleRow[];

    // -----------------------------------------------------------------------
    // 3. Reproducibility check: same input + same seed -> identical schedule
    // -----------------------------------------------------------------------
    const reproSeed = 12345;
    const r1 = solveTimetable(realInput, {
      theatreCapacity,
      generationMaxTimeMs: 60_000,
      semesterMaxTimeMs: 60_000,
      randomSeed: reproSeed,
      referenceSchedules: [baselineRows],
    });
    const r2 = solveTimetable(realInput, {
      theatreCapacity,
      generationMaxTimeMs: 60_000,
      semesterMaxTimeMs: 60_000,
      randomSeed: reproSeed,
      referenceSchedules: [baselineRows],
    });
    assert(r1.ok && r2.ok, 'reproducibility runs both succeed');
    if (r1.ok && r2.ok) {
      const h1 = computeNormalizedScheduleHash(r1.schedules);
      const h2 = computeNormalizedScheduleHash(r2.schedules);
      assertEqual(h1, h2, 'same input + same seed produces identical normalized schedule hash');
      assertEqual(
        r1.diagnostics.selectedAttemptIndex,
        r2.diagnostics.selectedAttemptIndex,
        'same seed selects same attempt index',
      );
      assertEqual(
        r1.diagnostics.totalNodes,
        r2.diagnostics.totalNodes,
        'same seed explores identical node count',
      );
    }

    // -----------------------------------------------------------------------
    // 4. 12-seed diversity + official hard-constraint validation on REAL data
    // -----------------------------------------------------------------------
    const FIXED_SEEDS = [0, 1, 2, 3, 7, 13, 42, 100, 999, 12345, 987654, 13371337];
    const seedResults: Array<{
      seed: number;
      ok: boolean;
      hash: string;
      rows: AttemptScopedScheduleRow[];
      nodes: number;
      backtracks: number;
      attempts: number;
      selectedMode: string;
      elapsedMs: number;
      gaps: number;
      hardIssues: number;
      roomIssues: number;
      diffVsBaseline: ReturnType<typeof compareSchedules>;
    }> = [];

    console.log('\n=== PHASE 23: 12-SEED REAL MIDTERM [1,3,5,7] EXPERIMENT ===');
    for (const seed of FIXED_SEEDS) {
      const t0 = performance.now();
      const res = solveTimetable(realInput, {
        theatreCapacity,
        generationMaxTimeMs: 60_000,
        semesterMaxTimeMs: 60_000,
        randomSeed: seed,
        referenceSchedules: [baselineRows],
      });
      const elapsedMs = Number((performance.now() - t0).toFixed(1));
      assert(res.ok, `seed=${seed} succeeds`);
      if (!res.ok) continue;

      const mapped: AttemptScopedScheduleRow[] = res.schedules.map((s, idx) => ({
        _id: `mem-${seed}-${idx}`,
        generationId: `mem-${seed}`,
        generationAttemptId: `att-${seed}`,
        ...s,
        createdAt: new Date(),
      }));

      // Allocate real rooms (read-only room lookup from cloneDb)
      const roomRes = await allocateRoomsForGeneration(cloneDb, mapped);
      assertEqual(roomRes.issues.length, 0, `seed=${seed} has 0 room allocation issues`);

      // Official pre-persist/pre-promotion schedule integrity validator
      const integrity = validateScheduleIntegrity(roomRes.rows, integrityContext);
      assert(integrity.ok, `seed=${seed} passes official validateScheduleIntegrity`);

      const hash = computeNormalizedScheduleHash(roomRes.rows).slice(0, 16);
      const quality = measureSoftQuality(roomRes.rows);
      const diffVsBaseline = compareSchedules(baselineRows, roomRes.rows);
      const winDiag =
        res.diagnostics.attemptDiagnostics?.[res.diagnostics.selectedAttemptIndex ?? 0];

      seedResults.push({
        seed,
        ok: true,
        hash,
        rows: roomRes.rows,
        nodes: res.diagnostics.totalNodes,
        backtracks: res.diagnostics.backtracks,
        attempts: res.diagnostics.totalSolveAttempts,
        selectedMode: winDiag?.mode ?? 'unknown',
        elapsedMs,
        gaps: quality.totalInternalGaps,
        hardIssues: integrity.issues.length,
        roomIssues: roomRes.issues.length,
        diffVsBaseline,
      });

      console.log(
        JSON.stringify({
          seed,
          ok: true,
          hash,
          mode: winDiag?.mode,
          diffVsBaseline: `${diffVsBaseline.changedPlacements}/${diffVsBaseline.totalPlacements} (${diffVsBaseline.changedPercent}%)`,
          structuralVsBaseline: `${diffVsBaseline.structuralChangedPlacements}/${diffVsBaseline.totalPlacements} (${diffVsBaseline.structuralChangedPercent}%)`,
          day: diffVsBaseline.dayChanges,
          period: diffVsBaseline.periodChanges,
          room: diffVsBaseline.roomChanges,
          lab: diffVsBaseline.labChanges,
          gaps: quality.totalInternalGaps,
          nodes: res.diagnostics.totalNodes,
          backtracks: res.diagnostics.backtracks,
          attempts: res.diagnostics.totalSolveAttempts,
          ms: elapsedMs,
          hardIssues: integrity.issues.length,
          roomIssues: roomRes.issues.length,
        }),
      );
    }

    const uniqueHashes = new Set(seedResults.map((r) => r.hash));
    assert(
      uniqueHashes.size >= 8,
      `at least 8 distinct valid schedules across 12 seeds (unique=${uniqueHashes.size})`,
    );

    // Pairwise diversity across all 12 seeds (66 pairs)
    let minChanged = Infinity;
    let maxChanged = 0;
    let sumChanged = 0;
    let minStruct = Infinity;
    let maxStruct = 0;
    let sumStruct = 0;
    let pairCount = 0;
    let pairsOver20 = 0;
    for (let i = 0; i < seedResults.length; i++) {
      for (let j = i + 1; j < seedResults.length; j++) {
        const d = compareSchedules(seedResults[i].rows, seedResults[j].rows);
        if (d.changedPercent < minChanged) minChanged = d.changedPercent;
        if (d.changedPercent > maxChanged) maxChanged = d.changedPercent;
        sumChanged += d.changedPercent;
        if (d.structuralChangedPercent < minStruct) minStruct = d.structuralChangedPercent;
        if (d.structuralChangedPercent > maxStruct) maxStruct = d.structuralChangedPercent;
        sumStruct += d.structuralChangedPercent;
        if (d.structuralChangedPercent >= 20) pairsOver20++;
        pairCount++;
      }
    }
    console.log(
      `\n12-seed summary: unique=${uniqueHashes.size}/12, pairs=${pairCount}, ` +
        `changed% [min=${minChanged}, max=${maxChanged}, mean=${(sumChanged / pairCount).toFixed(2)}], ` +
        `structural(day/period)% [min=${minStruct}, max=${maxStruct}, mean=${(sumStruct / pairCount).toFixed(2)}], ` +
        `pairs>=20%: ${pairsOver20}/${pairCount}`,
    );
    assert(maxStruct >= 20, `achieves >=20% structural day/period diversity (max=${maxStruct}%)`);

    // -----------------------------------------------------------------------
    // 5. Pathological seed + deterministic fallback resilience test
    // -----------------------------------------------------------------------
    console.log('\n=== PHASE 23: PATHOLOGICAL SEED & DETERMINISTIC FALLBACK TEST ===');
    const pathologicalRngFactory = (_seed: number): Random => ({
      nextDouble: () => 0.999999,
    });
    const tPath = performance.now();
    const fallbackRes = solveTimetable(realInput, {
      theatreCapacity,
      generationMaxTimeMs: 30_000,
      semesterMaxTimeMs: 30_000,
      randomSeed: 999,
      randomizedAttempts: 3,
      // Force every randomized attempt to hit node_limit so deterministic fallback MUST fire
      randomizedAttemptMaxNodes: 15,
      createRandom: pathologicalRngFactory,
    });
    const pathMs = Number((performance.now() - tPath).toFixed(1));
    assert(fallbackRes.ok, 'deterministic fallback succeeds when all randomized attempts hit node cap');
    const attDiags = fallbackRes.diagnostics.attemptDiagnostics ?? [];
    assertEqual(attDiags.length, 4, '3 bounded randomized attempts + 1 deterministic fallback = 4 attempts');
    assert(
      attDiags.slice(0, 3).every((a) => a.mode === 'randomized' && !a.ok && a.nodes <= 20),
      'all 3 randomized attempts aborted cleanly within tight node cap',
    );
    assertEqual(attDiags[3]?.mode, 'deterministic_fallback', '4th attempt is deterministic_fallback');
    assert(attDiags[3]?.ok === true, 'deterministic_fallback succeeded');
    assert(pathMs < 15_000, `pathological + fallback completed well within budget (${pathMs}ms)`);
    console.log(
      JSON.stringify({
        ok: fallbackRes.ok,
        elapsedMs: pathMs,
        attempts: attDiags.map((a) => ({
          idx: a.attemptIndex,
          mode: a.mode,
          ok: a.ok,
          nodes: a.nodes,
          backtracks: a.backtracks,
          ms: a.elapsedMs,
        })),
      }),
    );
  } finally {
    await testDb.dropDatabase().catch(() => undefined);
    const fpAfter = await fingerprintClone(client);
    console.log('\nclone fingerprint after: ', JSON.stringify(fpAfter));
    assertEqual(fpAfter, fpBefore, 'uniconnect_clone fingerprint is completely unchanged');
    await client.close();
  }

  console.log(`\n${passes} passed, ${failures} failed`);
  if (failures > 0) process.exit(1);
}

void main();
