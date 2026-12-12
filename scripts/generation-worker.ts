// ============================================================================
// scripts/generation-worker.ts
//
// PHASE_2G118 — automatic background generation worker.
//
// This process is the second half of `pnpm run dev` (it runs next to the web
// server as a separate, managed process; see the root package.json). It:
//
//   • loads the SAME .env.local the web server loads (@next/env),
//   • FAILS CLOSED unless the configured database is explicitly allowed
//     (GENERATION_WORKER_MODE=test|live) and reachable,
//   • claims only jobs explicitly authorized by a user Generate action
//     (dispatch.state ∈ {AUTHORIZED, CLAIMED}),
//   • executes the exact same pipeline as the CLI dispatcher (solver → room
//     allocation → integrity gates → staging → promotion fence → COMPLETED),
//   • never runs solver code inside an HTTP handler,
//   • drains event writes and shuts down gracefully on SIGINT/SIGTERM.
//
// It NEVER claims historical PENDING jobs (no marker) and it never runs as
// part of the web server's process.
//
// Usage (documented, but users never need it under `pnpm run dev`):
//   pnpm run worker:doctor   — configuration + connectivity self-test, no claims
// ============================================================================

// @next/env is CommonJS carrying `__esModule: true` and NO `default` export.
// Under this runtime neither an ESM default destructure nor a named import
// resolves (both fail at load time), so load the identical CJS module the
// way the Next runtime itself does: createRequire. Same package, same
// loadEnvConfig(process.cwd(), dev) semantics as server.mjs.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { loadEnvConfig } = require('@next/env') as typeof import('@next/env');
loadEnvConfig(process.cwd(), process.env.NODE_ENV !== 'production');

import { MongoClient } from 'mongodb';
import { randomUUID } from 'node:crypto';
import {
  createDispatcherDeps,
} from '../lib/generation/dispatcher-runtime.ts';
import { runDispatcherLoop } from '../lib/generation/dispatcher.ts';
import {
  ensureGenerationIndexes,
  isIsolatedGenerationDbName,
  verifyRequiredNoveltyIndexes,
} from '../lib/generation/indexes.ts';
import { GenerationEventStore } from '../lib/generation/event-store.ts';
import {
  WorkerEventCollector,
  mergeCompletedPayload,
  normalizeDispatchEvent,
  type DispatcherEventLike,
} from '../lib/generation/event-adapter.ts';

// PHASE_2G110 live budgets (same as the operator dispatcher). The worker
// refuses to start with any other values; they are not negotiable here.
const LIVE_GENERATION_MAX_TIME_MS = 600_000;
const LIVE_SEMESTER_MAX_TIME_MS = 540_000;
const DEFAULT_POLL_MS = 1_000;

interface WorkerAuthConfig {
  mode: 'test' | 'live';
  allowedDbs: string[];
  pollMs: number;
}

function log(event: string, fields: Record<string, unknown> = {}): void {
  console.info(JSON.stringify({ scope: 'generation-worker', event, ...fields }));
}
function logError(event: string, fields: Record<string, unknown> = {}): void {
  console.error(JSON.stringify({ scope: 'generation-worker', event, ...fields }));
}

function failClosed(event: string, message: string, fields: Record<string, unknown> = {}): never {
  logError(event, { message, ...fields });
  process.exit(1);
}

function loadWorkerAuthConfig(): WorkerAuthConfig {
  const modeRaw = process.env.GENERATION_WORKER_MODE;
  if (!modeRaw) {
    throw new Error(
      'GENERATION_WORKER_MODE is not set. Set to "test" or "live" (see .env.local / docs).',
    );
  }
  if (modeRaw !== 'test' && modeRaw !== 'live') {
    throw new Error(`Invalid GENERATION_WORKER_MODE: ${modeRaw}. Expected 'test' or 'live'.`);
  }
  const allowedDbs: string[] = [];
  const raw = process.env.GENERATION_WORKER_ALLOWED_DBS;
  if (raw) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed) allowedDbs.push(trimmed);
    }
  }
  if (modeRaw === 'live' && allowedDbs.length === 0) {
    throw new Error('GENERATION_WORKER_MODE=live requires GENERATION_WORKER_ALLOWED_DBS to be set.');
  }
  const pollMs = Number(process.env.GENERATION_WORKER_POLL_MS ?? DEFAULT_POLL_MS);
  return { mode: modeRaw, allowedDbs, pollMs: Number.isFinite(pollMs) && pollMs >= 100 ? pollMs : DEFAULT_POLL_MS };
}

function isWorkerAuthorized(
  config: WorkerAuthConfig,
  dbName: string,
): { authorized: boolean; reason: string } {
  if (config.mode === 'test') {
    if (isIsolatedGenerationDbName(dbName)) {
      return { authorized: true, reason: 'isolated_test_database' };
    }
    return { authorized: false, reason: 'non_isolated_database_in_test_mode' };
  }
  if (config.allowedDbs.includes(dbName)) {
    return { authorized: true, reason: 'explicit_allowlist' };
  }
  return { authorized: false, reason: 'database_not_in_allowlist' };
}

function persistGenerationEvent(
  store: GenerationEventStore,
  event: DispatcherEventLike,
): void {
  const normalized = normalizeDispatchEvent(event);
  if (!normalized) return; // global event (no generationId): log-only, never persisted
  store.append({
    generationId: normalized.generationId,
    eventType: normalized.eventType,
    jobId: normalized.jobId,
    attemptId: normalized.attemptId,
    payload: normalized.payload,
  });
}

async function main(): Promise<void> {
  const doctor = process.argv.includes('--doctor');

  let config: WorkerAuthConfig;
  try {
    config = loadWorkerAuthConfig();
  } catch (error) {
    failClosed('worker_config_invalid', error instanceof Error ? error.message : String(error));
  }

  const uri = process.env.MONGODB_URI;
  const dbName = process.env.MONGODB_DB;
  if (!uri) failClosed('worker_config_invalid', 'MONGODB_URI is not set');
  if (!dbName) failClosed('worker_config_invalid', 'MONGODB_DB is not set');

  // Fail closed unless the CONFIGURED database is explicitly allowed.
  const auth = isWorkerAuthorized(config, dbName);
  if (!auth.authorized) {
    failClosed(
      'database_not_authorized',
      `refusing to run against database '${dbName}': ${auth.reason}. ` +
        'Set GENERATION_WORKER_MODE and GENERATION_WORKER_ALLOWED_DBS explicitly.',
      { dbName, mode: config.mode },
    );
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  const db = client.db(dbName);

  // Same guard as the CLI dispatcher: refuse to act on a surprised-identity DB.
  if (db.databaseName !== dbName) {
    failClosed('database_identity_mismatch', `configured '${dbName}' but connected to '${db.databaseName}'`);
  }
  await db.command({ ping: 1 });

  log('worker_authorized', { dbName, mode: config.mode, authorization: auth.reason, pid: process.pid });

  const authorizedPending = await db
    .collection('generationJobs')
    .countDocuments({ status: 'PENDING', 'dispatch.state': 'AUTHORIZED' });
  if (doctor) {
    const stats = await db.stats();
    const counts: Record<string, number> = {};
    for (const status of ['PENDING', 'CLAIMED', 'RUNNING', 'COMPLETED', 'FAILED', 'DEAD_LETTER'] as const) {
      counts[status] = await db.collection('generationJobs').countDocuments({ status });
    }
    const noveltyIndexes = await verifyRequiredNoveltyIndexes(db);
    log('worker_doctor', {
      ok: true,
      dbName,
      mode: config.mode,
      authorizedPending,
      unauthorizedPending: counts.PENDING - authorizedPending,
      jobCounts: counts,
      noveltyIndexesReady: noveltyIndexes.ok,
      noveltyIndexesMissing: noveltyIndexes.missing,
      noveltyIndexesIncompatible: noveltyIndexes.incompatible,
      collections: stats.objects ?? 0,
      generationMaxTimeMs: LIVE_GENERATION_MAX_TIME_MS,
      semesterMaxTimeMs: LIVE_SEMESTER_MAX_TIME_MS,
    });
    await client.close();
    return;
  }

  if (config.mode === 'test') {
    await ensureGenerationIndexes(db);
  }

  // PHASE 32 (P31-B1) — Read-only startup readiness check. Never auto-creates
  // indexes in live mode; operators must run scripts/migrate-novelty-indexes.ts.
  const startupNoveltyReadiness = await verifyRequiredNoveltyIndexes(db);
  if (!startupNoveltyReadiness.ok) {
    logError('novelty_indexes_not_ready', {
      dbName,
      missing: startupNoveltyReadiness.missing,
      incompatible: startupNoveltyReadiness.incompatible,
      remediation: `Run: npx tsx scripts/migrate-novelty-indexes.ts --db ${dbName} --dry-run`,
    });
  }

  log('worker_started', {
    dbName,
    pollMs: config.pollMs,
    generationMaxTimeMs: LIVE_GENERATION_MAX_TIME_MS,
    semesterMaxTimeMs: LIVE_SEMESTER_MAX_TIME_MS,
    authorizedPending,
    noveltyIndexesReady: startupNoveltyReadiness.ok,
    budgetsNote: 'live budgets; do not edit here',
  });

  let stopping = false;
  const stop = (signal: string) => {
    stopping = true;
    log('shutdown_requested', { signal });
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGBREAK', () => stop('SIGBREAK'));
  process.on('unhandledRejection', (reason) => {
    logError('unhandled_rejection', { reason: reason instanceof Error ? reason.message : String(reason) });
    process.exitCode = 1;
    stopping = true;
  });
  process.on('uncaughtException', (error) => {
    logError('uncaught_exception', { reason: error.message });
    process.exitCode = 1;
    stopping = true;
  });

  try {
    const eventStore = new GenerationEventStore(db);
    const workerEvents = new WorkerEventCollector();
    const workerId = `background-${randomUUID()}`;

    const deps = createDispatcherDeps(db, {
      workerId,
      generationMaxTimeMs: LIVE_GENERATION_MAX_TIME_MS,
      semesterMaxTimeMs: LIVE_SEMESTER_MAX_TIME_MS,
      authorizedOnly: true,
      onWorkerEvent: (generationId, _event, payload) => {
        // Capture worker completion diagnostics; merged into the merged
        // generation_completed document below. Never persisted directly.
        workerEvents.capture(generationId, _event, payload);
      },
      onEvent: (event) => {
        const merged = mergeCompletedPayload(
          event as DispatcherEventLike,
          workerEvents.snapshot(),
        );
        console.info(JSON.stringify({ scope: 'generation-worker', ...merged }));
        persistGenerationEvent(eventStore, merged);
      },
    });

    const deadLetterCount = await db
      .collection('generationJobs')
      .countDocuments({ status: 'DEAD_LETTER', 'dispatch.state': { $exists: true } });
    if (deadLetterCount > 0) {
      logError('dead_letter_authorized_jobs', { count: deadLetterCount });
    }

    const summary = await runDispatcherLoop(deps, {
      pollMs: config.pollMs,
      recoverLeases: true,
      // Historical reconciliation is intentionally OFF for the automatic
      // worker: it never touches jobs it was not explicitly authorized to
      // run. Authorized crash recovery happens through claim-time lease
      // stealing (dispatch.state ∈ {AUTHORIZED, CLAIMED}) and through the
      // generation fencing rules inside the existing pipeline.
      reconcileEveryMs: Number.POSITIVE_INFINITY,
      shouldStop: () => stopping,
    });

    const drained = await eventStore.drain();
    log('worker_stopped', {
      processed: summary.processed,
      iterations: summary.iterations,
      stopped: summary.stopped,
      eventWrites: drained.written,
      eventDuplicates: drained.duplicates,
      eventWriteFailures: drained.failures,
    });
  } finally {
    await client.close().catch(() => undefined);
  }
}

main().catch((error) => {
  failClosed('worker_crashed', error instanceof Error ? error.message : String(error));
});
