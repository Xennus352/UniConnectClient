// ============================================================================
// lib/generation/indexes.ts
//
// Index definitions for the generation engine.
//
// `ensureGenerationIndexes` is intentionally NOT called from application
// startup. It is used by the isolated integration tests and by an explicit
// operator script against a verified non-production database.
// ============================================================================

import type { Db } from 'mongodb';

export const ISOLATED_DB_PATTERN = /^uniconnect_phase2g(32|33|34|36|112|113|118)_test_[a-z0-9_]+$/;

export function isIsolatedGenerationDbName(name: string): boolean {
  return ISOLATED_DB_PATTERN.test(name);
}

export function assertIsolatedGenerationDbName(name: string): void {
  if (!isIsolatedGenerationDbName(name)) {
    throw new Error(
      `Refusing generation index/repair work on database '${name}'. ` +
        'Only uniconnect_phase2g32_test_* / uniconnect_phase2g33_test_* / uniconnect_phase2g34_test_* / uniconnect_phase2g36_test_* / uniconnect_phase2g112_test_* / uniconnect_phase2g113_test_* / uniconnect_phase2g118_test_* databases are allowed.',
    );
  }
}

interface IndexDefinition {
  collection: string;
  keys: Record<string, 1 | -1>;
  name: string;
  unique?: boolean;
  expireAfterSeconds?: number;
  partialFilterExpression?: Record<string, unknown>;
}

export const GENERATION_INDEXES: IndexDefinition[] = [
  {
    collection: 'generationJobs',
    keys: { activeKey: 1 },
    name: 'generationJobs_activeKey_unique',
    unique: true,
    partialFilterExpression: { activeKey: { $exists: true } },
  },
  {
    collection: 'generationJobs',
    keys: { status: 1, availableAt: 1 },
    name: 'generationJobs_status_availableAt',
  },
  {
    collection: 'generationJobs',
    keys: { generationId: 1, jobSequence: -1 },
    name: 'generationJobs_generation_sequence',
  },
  {
    collection: 'generationJobs',
    keys: { status: 1, leaseExpiresAt: 1 },
    name: 'generationJobs_status_lease',
  },
  {
    collection: 'generationSessions',
    keys: { status: 1, leaseExpiresAt: 1 },
    name: 'generationSessions_status_lease',
  },
  {
    collection: 'generationSessions',
    keys: { termId: 1, status: 1, createdAt: -1 },
    name: 'generationSessions_term_status_created',
  },
  {
    collection: 'generationSessions',
    keys: { status: 1, createdAt: 1 },
    name: 'generationSessions_status_created',
  },
  {
    collection: 'classSchedules',
    keys: { generationId: 1, generationAttemptId: 1 },
    name: 'classSchedules_generation_attempt',
  },
  {
    collection: 'classSchedules',
    keys: { termId: 1, generationId: 1 },
    name: 'classSchedules_term_generation',
  },
  {
    collection: 'timetableLocks',
    keys: { expiresAt: 1 },
    name: 'timetableLocks_expiresAt_ttl',
    expireAfterSeconds: 0,
  },
  // PHASE 29 — Novelty history lookup & concurrency-safe reservation indexes.
  {
    collection: 'generationSessions',
    keys: { configFingerprint: 1, inputFingerprint: 1, status: 1 },
    name: 'generationSessions_novelty_fingerprints_status',
  },
  {
    collection: 'noveltyReservations',
    keys: { scopeKey: 1, structuralIdentity: 1 },
    name: 'noveltyReservations_scope_identity_active_unique',
    unique: true,
    partialFilterExpression: { status: { $in: ['RESERVED', 'COMMITTED'] } },
  },
  {
    collection: 'noveltyReservations',
    keys: { scopeKey: 1, status: 1, leaseExpiresAt: 1 },
    name: 'noveltyReservations_scope_status_lease',
  },
];

export interface IndexResult {
  collection: string;
  name: string;
  created: boolean;
}

/**
 * Create the generation indexes. Callers must pass an isolated database; this
 * function refuses known production names itself as a second line of defence.
 */
export async function ensureGenerationIndexes(db: Db): Promise<IndexResult[]> {
  assertIsolatedGenerationDbName(db.databaseName);
  const results: IndexResult[] = [];
  for (const definition of GENERATION_INDEXES) {
    await db.collection(definition.collection).createIndex(definition.keys, {
      name: definition.name,
      ...(definition.unique ? { unique: true } : {}),
      ...(definition.partialFilterExpression
        ? { partialFilterExpression: definition.partialFilterExpression }
        : {}),
      ...(definition.expireAfterSeconds !== undefined
        ? { expireAfterSeconds: definition.expireAfterSeconds }
        : {}),
    });
    results.push({
      collection: definition.collection,
      name: definition.name,
      created: true,
    });
  }
  return results;
}

// ============================================================================
// PHASE 32 (P31-B1) — Explicit Novelty Index Readiness & Guarded Migration
// ============================================================================

export const REQUIRED_NOVELTY_INDEX_NAMES = [
  'generationSessions_novelty_fingerprints_status',
  'noveltyReservations_scope_identity_active_unique',
  'noveltyReservations_scope_status_lease',
] as const;

export const REQUIRED_NOVELTY_INDEXES: readonly IndexDefinition[] = GENERATION_INDEXES.filter(
  (idx) => (REQUIRED_NOVELTY_INDEX_NAMES as readonly string[]).includes(idx.name),
);

export interface IncompatibleIndexInfo {
  collection: string;
  name: string;
  reason: string;
}

export interface NoveltyIndexReadinessResult {
  ok: boolean;
  dbName: string;
  verified: string[];
  missing: string[];
  incompatible: IncompatibleIndexInfo[];
}

export interface NoveltyReservationConflict {
  scopeKey: string;
  structuralIdentity: string;
  count: number;
  reservationIds: string[];
}

export interface IndexMigrationReport {
  ok: boolean;
  dbName: string;
  dryRun: boolean;
  created: string[];
  wouldCreate: string[];
  alreadyPresent: string[];
  incompatible: IncompatibleIndexInfo[];
  dataConflicts: NoveltyReservationConflict[];
  error?: string;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function keysEqualInOrder(
  actual: Record<string, unknown> | undefined,
  expected: Record<string, 1 | -1>,
): boolean {
  if (!actual) return false;
  const actualEntries = Object.entries(actual);
  const expectedEntries = Object.entries(expected);
  if (actualEntries.length !== expectedEntries.length) return false;
  return actualEntries.every(
    ([k, v], i) => k === expectedEntries[i][0] && v === expectedEntries[i][1],
  );
}

async function listCollectionIndexesSafe(
  db: Db,
  collectionName: string,
): Promise<Array<Record<string, unknown>>> {
  try {
    return (await db.collection(collectionName).indexes()) as Array<Record<string, unknown>>;
  } catch (err: unknown) {
    const code = (err as { code?: number })?.code;
    if (code === 26) return []; // NamespaceNotFound -> collection not created yet
    throw err;
  }
}

/**
 * Read-only readiness check verifying that every required novelty index exists
 * and matches the expected keys, uniqueness, and partialFilterExpression.
 */
export async function verifyRequiredNoveltyIndexes(
  db: Db,
): Promise<NoveltyIndexReadinessResult> {
  const verified: string[] = [];
  const missing: string[] = [];
  const incompatible: IncompatibleIndexInfo[] = [];

  const cache = new Map<string, Array<Record<string, unknown>>>();
  for (const def of REQUIRED_NOVELTY_INDEXES) {
    let existingList = cache.get(def.collection);
    if (!existingList) {
      existingList = await listCollectionIndexesSafe(db, def.collection);
      cache.set(def.collection, existingList);
    }

    const byName = existingList.find((idx) => idx.name === def.name);
    const byKeys = existingList.find((idx) =>
      keysEqualInOrder(idx.key as Record<string, unknown> | undefined, def.keys),
    );
    const match = byName ?? byKeys;

    if (!match) {
      missing.push(`${def.collection}.${def.name}`);
      continue;
    }

    const reasons: string[] = [];
    if (!keysEqualInOrder(match.key as Record<string, unknown> | undefined, def.keys)) {
      reasons.push(`keys mismatch (actual=${JSON.stringify(match.key)}, expected=${JSON.stringify(def.keys)})`);
    }
    const actualUnique = Boolean(match.unique);
    const expectedUnique = Boolean(def.unique);
    if (actualUnique !== expectedUnique) {
      reasons.push(`unique mismatch (actual=${actualUnique}, expected=${expectedUnique})`);
    }
    const actualPartial = match.partialFilterExpression
      ? canonicalJson(match.partialFilterExpression)
      : null;
    const expectedPartial = def.partialFilterExpression
      ? canonicalJson(def.partialFilterExpression)
      : null;
    if (actualPartial !== expectedPartial) {
      reasons.push(
        `partialFilterExpression mismatch (actual=${actualPartial ?? 'none'}, expected=${expectedPartial ?? 'none'})`,
      );
    }

    if (reasons.length > 0) {
      incompatible.push({
        collection: def.collection,
        name: String(match.name ?? def.name),
        reason: reasons.join('; '),
      });
    } else {
      verified.push(`${def.collection}.${def.name}`);
    }
  }

  return {
    ok: missing.length === 0 && incompatible.length === 0,
    dbName: db.databaseName,
    verified,
    missing,
    incompatible,
  };
}

/**
 * Read-only check detecting any existing active (RESERVED/COMMITTED)
 * noveltyReservations that would violate the unique partial index.
 * Never deletes or rewrites conflicting data.
 */
export async function checkNoveltyReservationDataConflicts(
  db: Db,
): Promise<{ ok: boolean; conflicts: NoveltyReservationConflict[] }> {
  const rows = await db
    .collection('noveltyReservations')
    .aggregate<{
      _id: { scopeKey: string; structuralIdentity: string };
      count: number;
      reservationIds: string[];
    }>([
      { $match: { status: { $in: ['RESERVED', 'COMMITTED'] } } },
      {
        $group: {
          _id: { scopeKey: '$scopeKey', structuralIdentity: '$structuralIdentity' },
          count: { $sum: 1 },
          reservationIds: { $push: '$_id' },
        },
      },
      { $match: { count: { $gt: 1 } } },
    ])
    .toArray();

  const conflicts: NoveltyReservationConflict[] = rows.map((r) => ({
    scopeKey: String(r._id.scopeKey ?? ''),
    structuralIdentity: String(r._id.structuralIdentity ?? ''),
    count: r.count,
    reservationIds: r.reservationIds.map(String),
  }));

  return { ok: conflicts.length === 0, conflicts };
}

export function isProductionDbName(dbName: string): boolean {
  return dbName.trim().toLowerCase() === 'uniconnect';
}

/**
 * Explicit, idempotent, guarded novelty index migration.
 * - Rejects production DB (`uniconnect`) unless `allowProduction: true`.
 * - Aborts without writing if incompatible indexes or conflicting active
 *   reservation data exist.
 * - Supports `dryRun: true` to report exact planned index creations.
 */
export async function migrateNoveltyIndexes(
  db: Db,
  options: { dryRun?: boolean; allowProduction?: boolean } = {},
): Promise<IndexMigrationReport> {
  const dryRun = Boolean(options.dryRun);
  const dbName = db.databaseName;

  if (isProductionDbName(dbName) && !options.allowProduction) {
    return {
      ok: false,
      dbName,
      dryRun,
      created: [],
      wouldCreate: [],
      alreadyPresent: [],
      incompatible: [],
      dataConflicts: [],
      error:
        `Refusing novelty index migration on production database '${dbName}' without explicit allowProduction approval.`,
    };
  }

  const [readiness, conflictCheck] = await Promise.all([
    verifyRequiredNoveltyIndexes(db),
    checkNoveltyReservationDataConflicts(db),
  ]);

  if (!conflictCheck.ok || readiness.incompatible.length > 0) {
    return {
      ok: false,
      dbName,
      dryRun,
      created: [],
      wouldCreate: [],
      alreadyPresent: readiness.verified,
      incompatible: readiness.incompatible,
      dataConflicts: conflictCheck.conflicts,
      error: !conflictCheck.ok
        ? `Found ${conflictCheck.conflicts.length} conflicting active reservation group(s); resolve manually before creating unique index.`
        : `Found ${readiness.incompatible.length} incompatible existing index definition(s); inspect and resolve manually.`,
    };
  }

  const missingSet = new Set(readiness.missing);
  const toCreate = REQUIRED_NOVELTY_INDEXES.filter((d) =>
    missingSet.has(`${d.collection}.${d.name}`),
  );

  if (dryRun) {
    return {
      ok: true,
      dbName,
      dryRun: true,
      created: [],
      wouldCreate: toCreate.map((d) => `${d.collection}.${d.name}`),
      alreadyPresent: readiness.verified,
      incompatible: [],
      dataConflicts: [],
    };
  }

  const created: string[] = [];
  for (const def of toCreate) {
    await db.collection(def.collection).createIndex(def.keys, {
      name: def.name,
      ...(def.unique ? { unique: true } : {}),
      ...(def.partialFilterExpression
        ? { partialFilterExpression: def.partialFilterExpression }
        : {}),
    });
    created.push(`${def.collection}.${def.name}`);
  }

  return {
    ok: true,
    dbName,
    dryRun: false,
    created,
    wouldCreate: [],
    alreadyPresent: readiness.verified,
    incompatible: [],
    dataConflicts: [],
  };
}
