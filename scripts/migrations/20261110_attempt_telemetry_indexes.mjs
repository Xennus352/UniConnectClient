// ============================================================================
// scripts/migrations/20261110_attempt_telemetry_indexes.mjs
//
// PHASE_2G113 — prepare (NOT execute on production) of the idempotency index
// for generationAttemptTelemetry.
//
// In APPLY mode (isolated test databases only by default; uniconnect_clone is
// ALWAYS refused):
//   1. Verifies the document shape of existing telemetry docs (if any).
//   2. Detects duplicate (generationId, attemptId) pairs; aborts with no
//      changes if found.
//   3. Creates a UNIQUE index on (generationId, attemptId).
//   4. Creates non-unique indexes on (termId, createdAt) and (generationId)
//      for the diagnostics API listing.
//
// DEFAULT BEHAVIOUR: --plan (no writes). --apply requires an isolated test
// database name (uniconnect_phase2g113_test_*) or an explicit
// --allow-production (which this phase never sets).
//
// Runs against a live database ONLY after explicit operator authorization.
// ============================================================================

import { MongoClient } from 'mongodb';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const dbArg = args.find((a) => a.startsWith('--db='));
const dbName = dbArg ? dbArg.slice('--db='.length) : null;
const allowProduction = args.includes('--allow-production');

function fail(message) {
  console.error(`attempt_telemetry_migration: ${message}`);
  process.exit(1);
}

if (!dbName) fail('--db=<name> is required');
if (dbName === 'uniconnect_clone' && !allowProduction) {
  fail('refusing to touch uniconnect_clone (the live database). This phase does not authorize the live migration.');
}
const isIsolated = /^uniconnect_phase2g113_test_/.test(dbName);
if (apply && !isIsolated && !allowProduction) {
  fail(`--apply requires an isolated test database name (uniconnect_phase2g113_test_*), got '${dbName}'`);
}

const MODE = apply ? 'APPLY' : 'PLAN';
const URI = process.env.MONGODB_URI ?? 'mongodb://uniconnect:uniconnect@localhost:27017/uniconnect_clone?authSource=admin';
const client = new MongoClient(URI, { serverSelectionTimeoutMS: 10_000 });
await client.connect();
const db = client.db(dbName);
console.log(JSON.stringify({ scope: 'attempt-telemetry-migration', mode: MODE, db: dbName }));

const docs = await db.collection('generationAttemptTelemetry').find({}).toArray();
console.log(JSON.stringify({ scope: 'attempt-telemetry-migration', event: 'scan', total: docs.length }));

const shapeIssues = docs.filter(
  (d) =>
    typeof d.generationId !== 'string' ||
    typeof d.attemptId !== 'string' ||
    d.attemptId.length === 0 ||
    d.schemaVersion !== 1,
);
const byKey = new Map();
for (const doc of docs) {
  const key = `${doc.generationId}|${doc.attemptId}`;
  const arr = byKey.get(key) ?? [];
  arr.push(doc);
  byKey.set(key, arr);
}
const conflicts = [...byKey.entries()].filter(([, arr]) => arr.length > 1);
console.log(
  JSON.stringify({
    scope: 'attempt-telemetry-migration',
    event: 'validate',
    shapeIssues: shapeIssues.length,
    conflicts: conflicts.map(([k, arr]) => ({ key: k, count: arr.length })),
  }),
);
if ((shapeIssues.length > 0 || conflicts.length > 0) && apply) {
  console.log(JSON.stringify({ scope: 'attempt-telemetry-migration', event: 'no_changes_applied', reason: 'shape_or_conflict_requires_operator_review' }));
  await client.close();
  process.exit(2);
}
if (MODE === 'PLAN') {
  console.log(JSON.stringify({ scope: 'attempt-telemetry-migration', event: 'plan-complete', wouldCreateIndexes: ['unique generationId+attemptId', 'generationId+createdAt', 'termId+createdAt'], note: 'apply mode does not run on uniconnect_clone; operator authorization required' }));
  await client.close();
  process.exit(0);
}

await db.collection('generationAttemptTelemetry').createIndex({ generationId: 1, attemptId: 1 }, { unique: true, name: 'generationAttemptTelemetry_generationId_attemptId_unique' });
await db.collection('generationAttemptTelemetry').createIndex({ generationId: 1, createdAt: -1 }, { name: 'generationAttemptTelemetry_generationId_createdAt' });
await db.collection('generationAttemptTelemetry').createIndex({ termId: 1, createdAt: -1 }, { name: 'generationAttemptTelemetry_termId_createdAt' });
const indexes = await db.collection('generationAttemptTelemetry').indexes();
console.log(JSON.stringify({ scope: 'attempt-telemetry-migration', event: 'indexes-created', indexes: indexes.map((i) => ({ name: i.name, unique: !!i.unique, key: i.key })) }));
await client.close();
