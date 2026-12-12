// ============================================================================
// scripts/migrate-novelty-indexes.ts
//
// PHASE 32 (P31-B1) — Explicit, guarded, idempotent operator CLI for creating
// required Phase 29 novelty MongoDB indexes.
//
// Usage:
//   npx tsx scripts/migrate-novelty-indexes.ts --db <dbName> [--dry-run] [--allow-production]
//
// Safety rules:
//   • Requires an explicit `--db <dbName>` argument (never falls back to env).
//   • Rejects `uniconnect` unless `--allow-production` is explicitly passed.
//   • Never drops or mutates incompatible indexes or conflicting data.
//   • Prints a structured JSON report and exits non-zero on any blocker.
// ============================================================================

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { loadEnvConfig } = require('@next/env') as typeof import('@next/env');
loadEnvConfig(process.cwd(), process.env.NODE_ENV !== 'production');

import { MongoClient } from 'mongodb';
import {
  migrateNoveltyIndexes,
  verifyRequiredNoveltyIndexes,
} from '../lib/generation/indexes.ts';

function parseArgs(argv: string[]) {
  let dbName: string | null = null;
  let dryRun = false;
  let allowProduction = false;
  let checkOnly = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--db' && argv[i + 1]) {
      dbName = argv[++i];
    } else if (arg.startsWith('--db=')) {
      dbName = arg.slice('--db='.length);
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--allow-production') {
      allowProduction = true;
    } else if (arg === '--check-only') {
      checkOnly = true;
    }
  }
  return { dbName, dryRun, allowProduction, checkOnly };
}

async function main(): Promise<void> {
  const { dbName, dryRun, allowProduction, checkOnly } = parseArgs(process.argv.slice(2));
  if (!dbName || !dbName.trim()) {
    console.error(
      JSON.stringify({
        ok: false,
        error: 'Explicit --db <dbName> argument is required.',
      }),
    );
    process.exit(1);
  }

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error(JSON.stringify({ ok: false, error: 'MONGODB_URI is not set.' }));
    process.exit(1);
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  try {
    const db = client.db(dbName.trim());
    if (checkOnly) {
      const readiness = await verifyRequiredNoveltyIndexes(db);
      console.log(JSON.stringify(readiness, null, 2));
      process.exit(readiness.ok ? 0 : 1);
    }

    const report = await migrateNoveltyIndexes(db, { dryRun, allowProduction });
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  process.exit(1);
});
