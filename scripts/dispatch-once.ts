// scripts/dispatch-once.ts
//
// One-shot convenience wrapper around the durable generation dispatcher.
//
// This is a thin alias for `scripts/generation-dispatcher.ts --once`: it runs a
// single dispatch turn and then stops. The full dispatcher (with lease
// recovery, health checks and scoped job targeting) lives in
// `scripts/generation-dispatcher.ts`.
//
// Safety: the same explicit allow-list applies. `GENERATION_DISPATCHER_MODE`
// must be `test` or `live`, and a `live` run additionally requires
// `GENERATION_DISPATCHER_ALLOWED_DBS` to contain the target database.

import { MongoClient } from 'mongodb';
import { runDispatcherLoop } from '../lib/generation/dispatcher.ts';
import { createDispatcherDeps } from '../lib/generation/dispatcher-runtime.ts';

interface Args {
  once: boolean;
  maxIterations: number;
  pollMs: number;
  workerId?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    once: false,
    maxIterations: Number.POSITIVE_INFINITY,
    pollMs: 2_000,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--once') args.once = true;
    else if (arg === '--max-iterations') args.maxIterations = Number(argv[++i]);
    else if (arg === '--poll-ms') args.pollMs = Number(argv[++i]);
    else if (arg === '--worker-id') args.workerId = argv[++i];
  }
  if (args.once) args.maxIterations = 1;
  if (!Number.isFinite(args.pollMs) || args.pollMs < 0) args.pollMs = 2_000;
  args.pollMs = Math.max(100, args.pollMs);
  if (
    args.maxIterations !== Number.POSITIVE_INFINITY &&
    (!Number.isFinite(args.maxIterations) || args.maxIterations < 1)
  ) {
    args.maxIterations = 1;
  }
  return args;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const { once, maxIterations, pollMs, workerId } = parseArgs(argv);

  // Load env. `@next/env` is CommonJS, so under Node's ESM interop the
  // named export is only reachable through the default export.
  const nextEnvModule = (await import('@next/env')) as unknown as {
    default?: typeof import('@next/env');
    loadEnvConfig?: typeof import('@next/env').loadEnvConfig;
  };
  const loadEnvConfig = nextEnvModule.loadEnvConfig ?? nextEnvModule.default?.loadEnvConfig;
  if (!loadEnvConfig) throw new Error('@next/env did not expose loadEnvConfig');
  const dev = process.env.NODE_ENV !== 'production';
  const { combinedEnv } = loadEnvConfig(process.cwd(), dev);
  const uri = combinedEnv.MONGODB_URI ?? process.env.MONGODB_URI;
  const dbName = combinedEnv.MONGODB_DB ?? process.env.MONGODB_DB;

  if (!uri || !dbName) throw new Error('MONGODB_URI and MONGODB_DB required');

  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(dbName);

  const modeRaw = combinedEnv.GENERATION_DISPATCHER_MODE ?? process.env.GENERATION_DISPATCHER_MODE;
  if (!modeRaw) throw new Error('GENERATION_DISPATCHER_MODE not set');
  if (modeRaw !== 'test' && modeRaw !== 'live') throw new Error(`Invalid mode: ${modeRaw}`);

  const allowedDbsRaw =
    combinedEnv.GENERATION_DISPATCHER_ALLOWED_DBS ?? process.env.GENERATION_DISPATCHER_ALLOWED_DBS;
  const allowedDbs: string[] = [];
  if (allowedDbsRaw) {
    for (const part of allowedDbsRaw.split(',')) {
      const trimmed = part.trim();
      if (trimmed) allowedDbs.push(trimmed);
    }
  }
  if (modeRaw === 'live' && allowedDbs.length === 0) {
    throw new Error('GENERATION_DISPATCHER_MODE=live requires GENERATION_DISPATCHER_ALLOWED_DBS');
  }
  if (!allowedDbs.includes(dbName)) {
    throw new Error(`Database '${dbName}' not authorized for mode '${modeRaw}'. Set GENERATION_DISPATCHER_ALLOWED_DBS.`);
  }

  const deps = createDispatcherDeps(db, {
    workerId,
    generationMaxTimeMs: 200_000, // 3 min cap for this run
  });

  const summary = await runDispatcherLoop(deps, {
    pollMs,
    maxIterations: once ? 1 : maxIterations,
    shouldStop: once ? () => true : undefined,
  });

  console.info(
    JSON.stringify({
      scope: 'generation-dispatcher',
      event: 'stopped',
      processed: summary.processed,
      iterations: summary.iterations,
      stopped: summary.stopped,
      recovered: summary.recovered.length,
    }),
  );

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
