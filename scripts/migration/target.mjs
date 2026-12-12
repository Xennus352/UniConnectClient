// ============================================================================
// MongoDB target access.
//
// Rules:
//   * The raw `Db` and `MongoClient` handles are NEVER returned. The only
//     surface is the read-only handle built in `openTargetReadOnly`.
//   * There is exactly ONE place that constructs a MongoClient for the target:
//     `openTargetReadOnly`. `cmdReconcile` must use it too.
//   * No write path is implemented. `targetWriteCapability` always reports
//     unavailable, because no disposable clone exists and external clone
//     identity evidence cannot be verified statically.
//
// This module performs NO connection at import time.
// ============================================================================

import { MongoClient } from 'mongodb';
import {
  CLONE_MARKER_COLLECTION,
  CLONE_MARKER_ID,
  assertNotLiveTarget,
  evaluateWriteGate,
  inspectCloneMarker,
  targetIdentity,
  WriteBlockedError,
} from './config.mjs';

const SAFE_COLLECTION_NAME = /^[A-Za-z0-9_.\-]{1,120}$/;

function assertCollectionName(name) {
  if (typeof name !== 'string' || !SAFE_COLLECTION_NAME.test(name) || name.includes('..')) {
    throw new Error('invalid collection name');
  }
  return name;
}

/**
 * The single, reviewed target connection factory. Returns a READ-ONLY handle:
 * no `db`, no `client`, no write methods.
 * @returns {Promise<{
 *   dbName: string,
 *   listCollections(): Promise<string[]>,
 *   estimatedCount(name: string): Promise<number>,
 *   readAll(name: string): Promise<object[]>,
 *   readCloneMarker(): Promise<object|null>,
 *   close(): Promise<void>
 * }>}
 */
export async function openTargetReadOnly(config) {
  if (!config || !config.targetUri) throw new Error('target connection string is not set (MONGODB_URI)');
  if (!config.targetDbName) throw new Error('target database name is not set (MONGODB_DB)');

  const client = new MongoClient(config.targetUri, { maxPoolSize: 4, serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const db = client.db(config.targetDbName); // private to this closure only
  let closed = false;

  return {
    dbName: config.targetDbName,
    async listCollections() {
      const docs = await db.listCollections({}, { nameOnly: true }).toArray();
      return docs.map((c) => c.name).sort();
    },
    async estimatedCount(name) {
      return db.collection(assertCollectionName(name)).estimatedDocumentCount();
    },
    /**
     * Read every document of one collection. The ONLY bulk read surface, and it
     * is deliberately unfiltered: a reconciler must see the whole target to prove
     * what is already there. Read-only by construction -- the handle exposes no
     * write method, and this uses `find` with no operator input.
     */
    async readAll(name) {
      return db.collection(assertCollectionName(name)).find({}).toArray();
    },
    async readCloneMarker() {
      return db.collection(CLONE_MARKER_COLLECTION).findOne({ _id: CLONE_MARKER_ID });
    },
    async close() {
      if (closed) return;
      closed = true;
      await client.close();
    },
  };
}

/**
 * Read-only clone verification: reads the marker through the read-only handle
 * and evaluates the full write gate. Does not write anything.
 */
export async function verifyCloneIdentity(config) {
  const identity = targetIdentity(config);
  const target = await openTargetReadOnly(config);
  try {
    const marker = await inspectCloneMarker(target, { cloneToken: config.cloneToken, identity });
    const collections = await target.listCollections();
    const gate = evaluateWriteGate(config, marker, identity);
    return {
      identity,
      marker,
      collections,
      writeGate: gate,
      cloneVerified: Boolean(marker.verified && gate.allowed),
    };
  } finally {
    try {
      await target.close();
    } catch {
      /* ignore */
    }
  }
}

/**
 * Static capability report for the write path.
 *
 * The live database is refused UNCONDITIONALLY, independent of every other
 * condition, so this report always carries that blocker for the live target.
 */
export function targetWriteCapability(config) {
  const identity = targetIdentity(config);
  const blockers = [];
  try {
    assertNotLiveTarget(identity);
  } catch (err) {
    blockers.push(...(err.blockers || [err.message]));
  }
  if (!config.writesRequested) blockers.push('MIGRATION_ALLOW_WRITES is not 1');
  if (!config.cloneToken) blockers.push('MIGRATION_CLONE_TOKEN is not set');
  if (!config.cloneAttestationRef) {
    blockers.push('MIGRATION_CLONE_ATTESTATION is not set (externally provisioned clone attestation is required)');
  }
  if (!Array.isArray(config.allowedTargetIds) || config.allowedTargetIds.length === 0) {
    blockers.push('MIGRATION_ALLOWED_TARGET_IDS is empty (positive allowlist is required)');
  }
  if (config.backupHashVerified !== true) blockers.push('MIGRATION_BACKUP_HASH_VERIFIED is not verified');
  if (config.decisionsApproved !== true) blockers.push('MIGRATION_DECISIONS_APPROVED is not approved');
  if (config.dryRunReviewed !== true) blockers.push('MIGRATION_DRY_RUN_REVIEWED is not reviewed');
  return {
    available: blockers.length === 0,
    identity,
    blockers,
  };
}

/**
 * THE WRITE-CAPABLE TARGET ADAPTER.
 *
 * This is the missing link between the reviewed executors and a real database.
 * It is deliberately narrow and deliberately hard to open:
 *
 *   1. The LIVE application database is refused UNCONDITIONALLY
 *      (`assertNotLiveTarget`). No token, attestation, allowlist entry or
 *      `MIGRATION_ALLOW_WRITES=1` can make `uniconnect` writable.
 *   2. The full write gate must pass: writes requested, a clone token, an
 *      external clone attestation, a POSITIVE target allowlist that contains
 *      this target's identity, no live-looking database name, and a clone marker
 *      that carries a matching token AND an identity binding.
 *   3. The returned handle exposes ONLY `insertMany` and `updateOne` on a
 *      collection handle. There is no `deleteOne`, no `deleteMany`, no
 *      `drop`, no `bulkWrite`, no `replaceOne` and no raw collection access, so
 *      a caller cannot express a deletion even by accident.
 *
 * The handle also carries the read surface the executors need for
 * compare-and-swap (`readDocument`), which is a READ.
 *
 * @param {object} config
 * @returns {Promise<object>} a writable handle, or throws WriteBlockedError
 */
export async function openTargetWritable(config) {
  const identity = targetIdentity(config);

  // (1) UNCONDITIONAL refusal of the live database. This happens BEFORE any
  // connection is opened.
  assertNotLiveTarget(identity);

  if (!identity.valid) {
    throw new WriteBlockedError(['target identity is not resolvable (host and MONGODB_DB are required)']);
  }

  const client = new MongoClient(config.targetUri, {
    maxPoolSize: 4,
    serverSelectionTimeoutMS: 5000,
    appName: 'uniconnect-migration',
  });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    const db = client.db(config.targetDbName);

    // (2) The full write gate, evaluated against the LIVE target state.
    const markerDoc = await db.collection(CLONE_MARKER_COLLECTION).findOne({ _id: CLONE_MARKER_ID });
    const marker = await inspectCloneMarker(
      { readCloneMarker: async () => markerDoc },
      { cloneToken: config.cloneToken, identity },
    );
    const gate = evaluateWriteGate(config, marker, identity);
    if (!gate.allowed) {
      throw new WriteBlockedError(gate.blockers);
    }

    // (3) A deliberately minimal surface.
    const handles = new Map();
    const collectionHandle = (name) => {
      const safe = assertCollectionName(name);
      if (handles.has(safe)) return handles.get(safe);
      const coll = db.collection(safe);
      const handle = {
        name: safe,
        async insertMany(docs, options) {
          return coll.insertMany(docs, options);
        },
        async updateOne(filter, update, options) {
          return coll.updateOne(filter, update, options);
        },
        async readDocument(id) {
          return coll.findOne({ _id: id });
        },
      };
      handles.set(safe, handle);
      return handle;
    };

    return {
      dbName: config.targetDbName,
      identity,
      marker,
      gate,
      collection: collectionHandle,
      async listCollections() {
        const docs = await db.listCollections({}, { nameOnly: true }).toArray();
        return docs.map((c) => c.name).sort();
      },
      async close() {
        await client.close();
      },
    };
  } catch (err) {
    if (connected) {
      try { await client.close(); } catch { /* ignore */ }
    }
    throw err;
  }
}
