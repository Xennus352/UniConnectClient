// ============================================================================
// scripts/migrations/20261110_generation_events_eventkey.mjs
//
// PHASE_2G117 — refined prepare (NOT executed on production) of the
// idempotency index for generationEvents.
//
// Phase 2G116 preflight proved the original migration unsafe for live data:
// live docs keep their identity inside `payload` (attemptId / jobId), and
// six legitimate historical re-run pairs collide on the computed key.
// Deleting or re-keying history is not an option.
//
// Refinement (applied):
//   • Identity resolution: doc.attemptId ?? doc.jobId ??
//     doc.payload?.attemptId ?? doc.payload?.jobId. Docs with no resolvable
//     identity are preserved and left unkeyed (reported, never deleted).
//   • Collision policy: group docs by computed key. A computed key that
//     every document in the group agrees on and that EXACTLY ONE document
//     produces gets the eventKey. Any key produced by MORE THAN ONE document
//     leaves EVERY document in that group unkeyed — nothing is deleted,
//     merged, retargeted or reassigned.
//   • Pre-existing eventKey mismatch aborts with ZERO changes: if a document
//     already carries an eventKey that does not match the key recomputed
//     from its identity, or if two already-keyed documents collide, no
//     document is modified at all.
//   • The live unique guarantee is a PARTIAL UNIQUE INDEX on
//     { generationId: 1, eventKey: 1 } restricted to documents whose
//     eventKey is a string — unkeyed legacy history is never indexed and
//     never conflicts; new post-fix writers (always string keys) are
//     fully protected.
//   • A supporting non-unique index on (generationId, sequence) is created
//     as before.
//   • No document is ever deleted by this migration.
//
// DEFAULT BEHAVIOUR: --plan (no writes; exit 0 even with conflicts, which
// are reported). --apply requires an isolated test database name
// (uniconnect_phase2g112_test_*) or --allow-production. uniconnect_clone is
// ALWAYS refused without an explicit operator authorization flag.
//
// Run: node scripts/migrations/20261110_generation_events_eventkey.mjs --plan --db=uniconnect_phase2g112_test_<suffix>
//      node scripts/migrations/20261110_generation_events_eventkey.mjs --apply --db=uniconnect_phase2g112_test_<suffix>
// ============================================================================

import { MongoClient } from 'mongodb';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const dbArg = args.find((a) => a.startsWith('--db='));
const dbName = dbArg ? dbArg.slice('--db='.length) : null;
const allowProduction = args.includes('--allow-production');

function fail(message) {
  console.error(`generation_events_migration: ${message}`);
  process.exit(1);
}

if (!dbName) fail('--db=<name> is required');
if (dbName === 'uniconnect_clone' && !allowProduction) {
  fail('refusing to touch uniconnect_clone (the live database). This phase does not authorize the live migration; the refined migration is NOT applied to production here.');
}
const isIsolated = /^uniconnect_phase2g112_test_/.test(dbName);
if (apply && !isIsolated && !allowProduction) {
  fail(`--apply requires an isolated test database name (uniconnect_phase2g112_test_*), got '${dbName}'`);
}

const MODE = apply ? 'APPLY' : 'PLAN';
const URI = process.env.MONGODB_URI ?? 'mongodb://uniconnect:uniconnect@localhost:27017/uniconnect_clone?authSource=admin';

const client = new MongoClient(URI, { serverSelectionTimeoutMS: 10_000 });
await client.connect();
const db = client.db(dbName);
console.log(JSON.stringify({ scope: 'generation-events-migration', mode: MODE, db: dbName }));

const collection = db.collection('generationEvents');
const docs = await collection.find({}).toArray();
console.log(JSON.stringify({ scope: 'generation-events-migration', event: 'scan', total: docs.length }));

// ---------------------------------------------------------------------------
// Identity resolution (legacy + post-fix shapes).
// ---------------------------------------------------------------------------
function identityOf(doc) {
  if (typeof doc?.attemptId === 'string' && doc.attemptId.length > 0) return doc.attemptId;
  if (typeof doc?.jobId === 'string' && doc.jobId.length > 0) return doc.jobId;
  if (typeof doc?.payload?.attemptId === 'string' && doc.payload.attemptId.length > 0) return doc.payload.attemptId;
  if (typeof doc?.payload?.jobId === 'string' && doc.payload.jobId.length > 0) return doc.payload.jobId;
  return null;
}

function keyOf(doc, identity) {
  return `${doc.generationId}:${doc.eventType}:${identity}`;
}

// Full in-memory analysis — completes before ANY write.
// Unsafe conditions (pre-existing key mismatch / keyed-doc collisions) abort
// with zero documents modified.
const analysis = {
  total: docs.length,
  keyed: [], // docs that will receive eventKey in this run
  alreadyKeyed: 0, // docs already carrying an eventKey we accept as-is
  unkeyable: [], // identity could not be resolved — preserved, reported
  collisionGroups: [], // computed key produced by >1 doc — every doc stays unkeyed
  mismatchedExistingKey: [], // doc already keyed with a DIFFERENT key than recomputed
  keyedCollidingWithEachOther: [], // ≥2 docs already carry the same string eventKey
  generationIdMissing: 0,
  eventTypeMissing: 0,
};

const byComputedKey = new Map(); // key -> [doc]
const byExistingKey = new Map(); // eventKey -> [doc] (docs that already carry one)

for (const doc of docs) {
  if (typeof doc.generationId !== 'string' || doc.generationId.length === 0) analysis.generationIdMissing += 1;
  if (typeof doc.eventType !== 'string' || doc.eventType.length === 0) analysis.eventTypeMissing += 1;
  const identity = identityOf(doc);
  if (typeof doc.eventKey === 'string' && doc.eventKey.length > 0) {
    byExistingKey.set(doc.eventKey, [...(byExistingKey.get(doc.eventKey) ?? []), doc]);
  }
  if (identity === null || typeof doc.generationId !== 'string' || typeof doc.eventType !== 'string') {
    analysis.unkeyable.push({ id: String(doc._id), generationId: doc.generationId ?? null, eventType: doc.eventType ?? null });
    continue;
  }
  const key = keyOf(doc, identity);
  byComputedKey.set(key, [...(byComputedKey.get(key) ?? []), doc]);
}

for (const [key, group] of byComputedKey) {
  if (group.length > 1) analysis.collisionGroups.push({ key, count: group.length, ids: group.map((d) => String(d._id)) });
}
for (const [key, group] of byExistingKey) {
  if (group.length > 1) analysis.keyedCollidingWithEachOther.push({ key, count: group.length, ids: group.map((d) => String(d._id)) });
}

// Pre-existing eventKey must equal the recomputed key for identity-resolvable
// docs; anything else is unsafe and aborts.
for (const [key, group] of byComputedKey) {
  for (const doc of group) {
    if (typeof doc.eventKey === 'string' && doc.eventKey.length > 0 && doc.eventKey !== key) {
      analysis.mismatchedExistingKey.push({ id: String(doc._id), existing: doc.eventKey, recomputed: key });
    }
  }
}

const unsafe =
  analysis.mismatchedExistingKey.length > 0 ||
  analysis.keyedCollidingWithEachOther.length > 0;

const plan = {
  total: analysis.total,
  resolvableGroups: byComputedKey.size,
  toBackfill: [...byComputedKey.entries()].filter(([, group]) => group.length === 1).reduce((n, [, group]) => n + group.length, 0),
  collisionDocsSkipped: analysis.collisionGroups.reduce((n, g) => n + g.count, 0),
  unkeyable: analysis.unkeyable.length,
  generationIdMissing: analysis.generationIdMissing,
  eventTypeMissing: analysis.eventTypeMissing,
  existingKeyCollisions: analysis.keyedCollidingWithEachOther.length,
  existingKeyMismatches: analysis.mismatchedExistingKey.length,
  unsafe,
  collisionGroups: analysis.collisionGroups,
  unkeyableIds: analysis.unkeyable.map((u) => u.id),
};
console.log(JSON.stringify({ scope: 'generation-events-migration', event: 'plan', ...plan }));

if (unsafe) {
  console.log(JSON.stringify({ scope: 'generation-events-migration', event: 'blocked', reason: 'unsafe_existing_eventkey', existingKeyMismatches: analysis.mismatchedExistingKey, existingKeyCollisions: analysis.keyedCollidingWithEachOther }));
  if (apply) {
    console.log(JSON.stringify({ scope: 'generation-events-migration', event: 'no_changes_applied', reason: 'abort_on_unsafe_condition' }));
    await client.close();
    process.exit(2);
  }
  await client.close();
  process.exit(0);
}

// Backfill set: documents whose computed key group is a singleton, that do
// not already carry a correct eventKey.
const backfillOps = [];
for (const [key, group] of byComputedKey) {
  if (group.length > 1) continue;
  const doc = group[0];
  if (typeof doc.eventKey === 'string' && doc.eventKey === key) {
    analysis.alreadyKeyed += 1;
    continue;
  }
  backfillOps.push({ id: doc._id, key });
}
console.log(JSON.stringify({ scope: 'generation-events-migration', event: 'backfill-plan', backfillOps: backfillOps.length, alreadyKeyed: analysis.alreadyKeyed }));

if (MODE === 'PLAN') {
  console.log(JSON.stringify({
    scope: 'generation-events-migration',
    event: 'plan-complete',
    wouldCreateIndexes: [
      'partial unique { generationId: 1, eventKey: 1 } where eventKey is a string',
      'non-unique { generationId: 1, sequence: 1 }',
    ],
    note: 'apply mode does not run on uniconnect_clone; execute only after operator authorization',
  }));
  await client.close();
  process.exit(0);
}

// ---------------------------------------------------------------------------
// APPLY — in-memory plan is known-safe at this point.
// ---------------------------------------------------------------------------
let backfilled = 0;
for (const op of backfillOps) {
  const result = await collection.updateOne(
    { _id: op.id, $or: [{ eventKey: { $exists: false } }, { eventKey: { $type: 'null' } }, { eventKey: op.key }] },
    { $set: { eventKey: op.key } },
  );
  backfilled += result.matchedCount;
}
console.log(JSON.stringify({ scope: 'generation-events-migration', event: 'backfill-complete', backfilled, skippedUnkeyable: analysis.unkeyable.length, skippedCollisionGroups: analysis.collisionGroups.length }));

// Partial unique index — unkeyed legacy history is never indexed/conflicting.
// MongoDB ≥ 3.2 supports partial indexes on standalone deployments.
await collection.createIndex(
  { generationId: 1, eventKey: 1 },
  { unique: true, partialFilterExpression: { eventKey: { $type: 'string' } }, name: 'generationEvents_generationId_eventKey_unique' },
);
await collection.createIndex({ generationId: 1, sequence: 1 }, { name: 'generationEvents_generationId_sequence' });
const indexes = await collection.indexes();
console.log(JSON.stringify({ scope: 'generation-events-migration', event: 'indexes-created', indexes: indexes.map((i) => ({ name: i.name, unique: !!i.unique, partialFilterExpression: i.partialFilterExpression ?? null, key: i.key })) }));

await client.close();
