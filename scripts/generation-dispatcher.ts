// ============================================================================
// scripts/generation-dispatcher.ts
//
// Opt-in durable generation dispatcher.
//
// This script is NOT started by `npm run dev` or by an HTTP route. It claims
// generation jobs, runs the frozen solver, persists attempt-scoped staging
// rows, and settles jobs. It refuses to run against the real clone/production
// database unless an operator explicitly opts in.
//
// Safety:
//   • Default deny: every database must be explicitly authorized
//   • Test mode: uniconnect_phase2g3[2346]_test_* databases allowed by default
//   • Live mode: only databases in GENERATION_DISPATCHER_ALLOWED_DBS allowed
//   • GENERATION_DISPATCHER_MODE must be 'test' or 'live'
// ============================================================================

import { MongoClient, type Db } from 'mongodb';
import { createDispatcherDeps } from '../lib/generation/dispatcher-runtime.ts';
import { runDispatcherLoop } from '../lib/generation/dispatcher.ts';
import {
  ensureGenerationIndexes,
  isIsolatedGenerationDbName,
} from '../lib/generation/indexes.ts';
import { GenerationEventStore } from '../lib/generation/event-store.ts';
import {
  WorkerEventCollector,
  mergeCompletedPayload,
  normalizeDispatchEvent,
  type DispatcherEventLike,
} from '../lib/generation/event-adapter.ts';

interface Args {
  once: boolean;
  pollMs: number;
  maxIterations: number;
  workerId?: string;
  healthCheck: boolean;
  jobId?: string;
  generationId?: string;
  expectedScope?: string[];
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    once: false,
    pollMs: 2_000,
    maxIterations: Number.POSITIVE_INFINITY,
    healthCheck: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--once') args.once = true;
    else if (arg === '--poll-ms') args.pollMs = Number(argv[++i]);
    else if (arg === '--max-iterations') args.maxIterations = Number(argv[++i]);
    else if (arg === '--worker-id') args.workerId = argv[++i];
    else if (arg === '--health-check') args.healthCheck = true;
    else if (arg === '--job-id') args.jobId = argv[++i];
    else if (arg === '--generation-id') args.generationId = argv[++i];
    else if (arg === '--expected-scope') {
      args.expectedScope = args.expectedScope ?? [];
      args.expectedScope.push(argv[++i]);
    }
  }
  const scoped = Boolean(args.jobId || args.generationId || args.expectedScope);
  if (scoped) {
    if (!args.jobId || !args.generationId || !args.expectedScope || args.expectedScope.length === 0) {
      throw new Error(
        '--job-id, --generation-id and --expected-scope must be provided together for a scoped run.',
      );
    }
    // A scoped run targets exactly one job; never loop on it.
    args.maxIterations = 1;
    args.once = true;
  }
  if (args.once) args.maxIterations = 1;
  if (!Number.isFinite(args.pollMs) || args.pollMs < 0) args.pollMs = 2_000;
  // A managed worker must never spin on an empty queue. 100 ms is a deliberate
  // lower bound; use a larger value (1-5 s) in production.
  args.pollMs = Math.max(100, args.pollMs);
  if (
    args.maxIterations !== Number.POSITIVE_INFINITY &&
    (!Number.isFinite(args.maxIterations) || args.maxIterations < 1)
  ) {
    args.maxIterations = 1;
  }
  return args;
}

function fail(message: string): never {
  console.error(`generation-dispatcher: ${message}`);
  process.exit(1);
}

/**
 * Persist one generation lifecycle event to the durable event store.
 *
 * Durable + idempotent: the append is tracked by the store and drained
 * before the Mongo client is closed; re-emitting the same logical event is a
 * no-op; bounded retry for transient failures; terminal failures are logged
 * with full context and never throw into the dispatch path — the
 * authoritative generation/job state is untouched by event persistence.
 */
function persistGenerationEvent(
  store: GenerationEventStore,
  event: DispatcherEventLike,
): void {
  const normalized = normalizeDispatchEvent(event);
  if (!normalized) return; // global event (no generationId): log-only, never persisted
  store.append(normalized);
}

/**
 * Parse repeated `--expected-scope <semesterId>=<sectionA>,<sectionB>` flags
 * into the scope map the dispatcher compares against the persisted generation.
 */
export function parseExpectedScope(values: string[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const raw of values) {
    const eq = raw.indexOf('=');
    if (eq <= 0) {
      throw new Error(
        `Invalid --expected-scope '${raw}'. Expected 'semesterId=sectionA,sectionB'.`,
      );
    }
    const semesterId = raw.slice(0, eq).trim();
    const sections = raw
      .slice(eq + 1)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!semesterId || sections.length === 0) {
      throw new Error(
        `Invalid --expected-scope '${raw}'. Expected 'semesterId=sectionA,sectionB'.`,
      );
    }
    if (out.has(semesterId)) {
      throw new Error(`Duplicate --expected-scope semester '${semesterId}'.`);
    }
    out.set(semesterId, new Set(sections));
  }
  return out;
}

interface DispatcherAuthConfig {
  mode: 'test' | 'live';
  allowedDbs: string[];
}

export function loadDispatcherAuthConfig(): DispatcherAuthConfig {
  const modeRaw = process.env.GENERATION_DISPATCHER_MODE;
  if (!modeRaw) {
    throw new Error('GENERATION_DISPATCHER_MODE is not set. Set to "test" or "live".');
  }
  if (modeRaw !== 'test' && modeRaw !== 'live') {
    throw new Error(`Invalid GENERATION_DISPATCHER_MODE: ${modeRaw}. Expected 'test' or 'live'.`);
  }

  const allowedDbsRaw = process.env.GENERATION_DISPATCHER_ALLOWED_DBS;
  const allowedDbs: string[] = [];
  if (allowedDbsRaw) {
    for (const part of allowedDbsRaw.split(',')) {
      const trimmed = part.trim();
      if (trimmed) allowedDbs.push(trimmed);
    }
  }

  if (modeRaw === 'live' && allowedDbs.length === 0) {
    throw new Error('GENERATION_DISPATCHER_MODE=live requires GENERATION_DISPATCHER_ALLOWED_DBS to be set.');
  }

  return { mode: modeRaw, allowedDbs };
}

export function isDispatcherAuthorized(
  config: DispatcherAuthConfig,
  dbName: string,
): { authorized: boolean; reason: string } {
  const isIsolatedTestDb = isIsolatedGenerationDbName(dbName);

  if (config.mode === 'test') {
    if (isIsolatedTestDb) {
      return { authorized: true, reason: 'isolated_test_database' };
    }
    return { authorized: false, reason: 'non_isolated_database_in_test_mode' };
  }

  // live mode: only explicitly allowlisted databases
  if (config.allowedDbs.includes(dbName)) {
    return { authorized: true, reason: 'explicit_allowlist' };
  }
  return { authorized: false, reason: 'database_not_in_allowlist' };
}

async function main(): Promise<void> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const uri = process.env.MONGODB_URI;
  const dbName = process.env.MONGODB_DB;
  if (!uri) fail('MONGODB_URI is not set');
  if (!dbName) fail('MONGODB_DB is not set');

  let requestedJob:
    | { jobId: string; generationId: string; expectedScope: Map<string, Set<string>> }
    | undefined;
  if (args.jobId && args.generationId && args.expectedScope) {
    try {
      requestedJob = {
        jobId: args.jobId,
        generationId: args.generationId,
        expectedScope: parseExpectedScope(args.expectedScope),
      };
    } catch (error) {
      fail(`Invalid scope: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  let authConfig: DispatcherAuthConfig;
  try {
    authConfig = loadDispatcherAuthConfig();
  } catch (error) {
    fail(`Configuration error: ${error instanceof Error ? error.message : String(error)}`);
  }
  const auth = isDispatcherAuthorized(authConfig, dbName);
  if (!auth.authorized) {
    fail(
      `refusing to dispatch against database '${dbName}': ${auth.reason}. ` +
        'Set GENERATION_DISPATCHER_MODE and GENERATION_DISPATCHER_ALLOWED_DBS explicitly.',
    );
  }

  console.info(
    JSON.stringify({
      scope: 'generation-dispatcher',
      event: 'database_authorized',
      dbName,
      mode: authConfig.mode,
      authorization: auth.reason,
    }),
  );

  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(dbName);

  // Verify actual connected database name matches configured name.
  // Prevents accidental permission inheritance from a similarly named DB.
  if (db.databaseName !== dbName) {
    fail(
      `database identity mismatch: configured '${dbName}' but connected to '${db.databaseName}'`,
    );
  }

  // Verify database connectivity before doing any work. A failed ping means
  // the dispatcher must fail fast rather than claiming jobs it cannot settle.
  await db.command({ ping: 1 });

  if (args.healthCheck) {
    const stats = await db.stats();
    const jobCounts: Record<string, number> = {};
    for (const status of [
      'PENDING',
      'RETRY',
      'CLAIMED',
      'RUNNING',
      'COMPLETED',
      'FAILED',
      'DEAD_LETTER',
      'CANCELLED',
    ] as const) {
      jobCounts[status] = await db.collection('generationJobs').countDocuments({ status });
    }
    console.info(
      JSON.stringify({
        scope: 'generation-dispatcher',
        event: 'health_check',
        dbName,
        ok: true,
        collections: stats.objects ?? 0,
        dataSize: stats.dataSize ?? 0,
        jobCounts,
      }),
    );
    await client.close();
    return;
  }

  let stopping = false;
  const stop = (signal: string) => {
    stopping = true;
    console.info(
      JSON.stringify({ scope: 'generation-dispatcher', event: 'shutdown_requested', signal }),
    );
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGBREAK', () => stop('SIGBREAK'));
  process.on('unhandledRejection', (reason) => {
    console.error(
      JSON.stringify({
        scope: 'generation-dispatcher',
        event: 'unhandled_rejection',
        reason: reason instanceof Error ? reason.message : String(reason),
      }),
    );
    process.exitCode = 1;
    stopping = true;
  });
  process.on('uncaughtException', (error) => {
    console.error(
      JSON.stringify({
        scope: 'generation-dispatcher',
        event: 'uncaught_exception',
        reason: error.message,
      }),
    );
    process.exitCode = 1;
    stopping = true;
  });

  try {
    // Index creation is restricted to disposable test databases in test mode.
    // Live-mode databases must have their indexes provisioned separately.
    if (authConfig.mode === 'test') {
      await ensureGenerationIndexes(db);
    } else {
      console.info(
        JSON.stringify({
          scope: 'generation-dispatcher',
          event: 'indexes_skipped',
          dbName,
          reason: 'live_mode_indexes_provisioned_separately',
        }),
      );
    }
    if (requestedJob) {
      console.info(
        JSON.stringify({
          scope: 'generation-dispatcher',
          event: 'scoped_job_requested',
          jobId: requestedJob.jobId,
          generationId: requestedJob.generationId,
          expectedScope: Object.fromEntries(
            [...requestedJob.expectedScope].map(([semesterId, sections]) => [
              semesterId,
              [...sections],
            ]),
          ),
        }),
      );
    }

    let scopedCompleted = false;
    const eventStore = new GenerationEventStore(db);
    const workerEvents = new WorkerEventCollector();
    // PHASE_2G110 live FINAL budgets: 600 s overall attempt wall-clock,
    // 540 s per semester. Measured solve time for the exact FINAL scope with
    // the corrected solver is ~87–285 s; the worker defaults (120 s / 60 s)
    // are insufficient. Hard constraints, node limits, the integrity gates and
    // the promotion fence are unaffected by these budgets — they only control
    // how long the search may run before the attempt aborts.
    const LIVE_GENERATION_MAX_TIME_MS = 600_000;
    const LIVE_SEMESTER_MAX_TIME_MS = 540_000;

    const deps = createDispatcherDeps(db, {
      workerId: args.workerId,
      generationMaxTimeMs: LIVE_GENERATION_MAX_TIME_MS,
      semesterMaxTimeMs: LIVE_SEMESTER_MAX_TIME_MS,
      requestedJob,
      onWorkerEvent: (generationId, _event, payload) => {
        // Capture the worker's completion diagnostics; merged into the
        // dispatcher's generation_completed payload below. Never persisted
        // directly (single pipeline, no competing documents).
        workerEvents.capture(generationId, _event, payload);
      },
      onEvent: (event) => {
        if (
          (event.type === 'generation_completed' ||
            event.type === 'generation_terminal_elsewhere') &&
          (!requestedJob || event.jobId === requestedJob.jobId)
        ) {
          scopedCompleted = true;
        }
        const merged = mergeCompletedPayload(
          event as DispatcherEventLike,
          workerEvents.snapshot(),
        );
        console.info(JSON.stringify({ scope: 'generation-dispatcher', ...merged }));
        persistGenerationEvent(eventStore, merged);
      },
    });

    // Dead-letter visibility at startup: operators can see poisoned jobs in
    // structured logs without opening a shell. Full inspection/requeue commands
    // are documented in docs/generation-dispatcher-deployment.md.
    const deadLetterCount = await db
      .collection('generationJobs')
      .countDocuments({ status: 'DEAD_LETTER' });
    const deadLetters = deadLetterCount
      ? await db
          .collection('generationJobs')
          .find(
            { status: 'DEAD_LETTER' },
            { projection: { generationId: 1, jobSequence: 1, lastError: 1, completedAt: 1 } },
          )
          .sort({ completedAt: -1 })
          .limit(20)
          .toArray()
      : [];
    if (deadLetterCount > 0) {
      console.warn(
        JSON.stringify({
          scope: 'generation-dispatcher',
          event: 'dead_letter_jobs',
          count: deadLetterCount,
          sample: deadLetters,
        }),
      );
    }

    const summary = await runDispatcherLoop(deps, {
      pollMs: args.pollMs,
      maxIterations: args.maxIterations,
      recoverLeases: true,
      shouldStop: () => stopping,
    });

    // Durable delivery: never close the Mongo client with outstanding event
    // writes. Drain the store — terminal failures are already logged with
    // context by the store and never affect the attempt's outcome.
    const drained = await eventStore.drain();

    console.info(
      JSON.stringify({
        scope: 'generation-dispatcher',
        event: 'stopped',
        processed: summary.processed,
        iterations: summary.iterations,
        stopped: summary.stopped,
        recovered: summary.recovered.length,
        eventWrites: drained.written,
        eventDuplicates: drained.duplicates,
        eventWriteFailures: drained.failures,
      }),
    );

    if (requestedJob && !scopedCompleted) {
      console.error(
        JSON.stringify({
          scope: 'generation-dispatcher',
          event: 'scoped_job_not_completed',
          jobId: requestedJob.jobId,
          generationId: requestedJob.generationId,
          reason: 'requested_job_was_not_claimed_or_did_not_reach_a_terminal_state',
        }),
      );
      process.exitCode = 2;
    }
  } finally {
    await client.close().catch(() => undefined);
  }
}

// Only run the dispatcher when this module is executed directly as a script.
// When imported (e.g., for testing), main() is not invoked automatically.
const scriptPath = process.argv[1].replace(/\\/g, '/');
// Resolve relative script paths to absolute for comparison with import.meta.url
const absoluteScriptPath = scriptPath.startsWith('/') || /^[A-Za-z]:/.test(scriptPath)
  ? scriptPath
  : `${process.cwd().replace(/\\/g, '/')}/${scriptPath}`;
const scriptUrl = import.meta.url.replace(/^file:\/*/, '').replace(/\\/g, '/');
if (absoluteScriptPath === scriptUrl || scriptUrl.startsWith(absoluteScriptPath + '/')) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
