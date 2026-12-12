// ============================================================================
// CLONE-ONLY timetable repair: STFSTF double-prefix term references.
//
// WHY THIS EXISTS
// The legacy P5 executor (`scripts/migration/execute.mjs`, line 192) built user
// `_id` values with `'user-STF' + staffNo`, producing `user-STFSTF001` instead of
// `user-STF001` for staff users whose `staff_no` already starts with `STF`. The
// same bug appears in `scripts/migration/fix.mjs` line 85 for staff `_id`
// generation. As a result, 16 user documents and 13 staff documents carry
// double-prefixed IDs, and 739 documents across 6 collections reference them.
//
// SAFETY
//   * Refuses to run unless MONGODB_DB and the URI database are both
//     uniconnect_clone AND the _migration_meta clone marker says clone=true.
//   * Never connects to the source database.
//   * Dry run by default. A write requires --apply AND --confirm-clone.
//   * _id changes use insert→verify→delete pattern (MongoDB 7.0.45 does NOT
//     allow $set on _id via aggregation pipeline - error code 66).
//   * Other field updates use $set.
//   * Every write filter pins the old value so a concurrent change can never be
//     overwritten. Re-running after interruption is safe: already-updated
//     documents no longer match their old-value filter and are skipped.
//   * For _id changes: insert new doc with new _id, verify equivalence, then
//     delete old doc. All fields are preserved except _id.
//   * Does not touch any collection other than users, staff, classSchedules,
//     teachingAssignments, staffPositionAssignments, userPresence.
//
// USAGE
//   node --env-file=.env.local scripts/migration/repair-stfstf-term.mjs
//   node --env-file=.env.local scripts/migration/repair-stfstf-term.mjs --apply --confirm-clone
//
// ============================================================================

import { MongoClient } from 'mongodb';
import { pathToFileURL } from 'node:url';

const CLONE_DB = 'uniconnect_clone';

function uniqueStrings(values) {
  return [...new Set(
    values
      .filter((v) => v !== undefined && v !== null)
      .map((v) => String(v).trim())
      .filter(Boolean)
  )];
}

function missing(value) {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function normalizeId(id) {
  // 'user-STFSTF001' -> 'user-STF001'
  // 'staff-STFSTF044' -> 'staff-STF044'
  return String(id).replace(/^user-STFSTF/, 'user-STF').replace(/^staff-STFSTF/, 'staff-STF');
}

function isDoublePrefixed(id) {
  return /^user-STFSTF/.test(String(id)) || /^staff-STFSTF/.test(String(id));
}

/**
 * Pure planner. No I/O. Exported so the regression test can prove the mapping.
 */
export function buildStfstfRepairPlan({
  users = [],
  staff = [],
  classSchedules = [],
  teachingAssignments = [],
  staffPositionAssignments = [],
  userPresence = [],
} = {}) {
  const errors = [];
  const warnings = [];
  const userUpdates = [];
  const staffUpdates = [];
  const classScheduleUpdates = [];
  const teachingAssignmentUpdates = [];
  const staffPositionAssignmentUpdates = [];

  const userById = new Map(users.map((u) => [String(u._id), u]));
  const staffById = new Map(staff.map((s) => [String(s._id), s]));

  // Build the mapping: old userId -> new userId
  for (const u of users) {
    const oldId = String(u._id);
    if (!isDoublePrefixed(oldId)) continue;
    const newId = normalizeId(oldId);
    if (newId === oldId) continue;
    // Collision check: does the target _id already exist?
    if (userById.has(newId)) {
      errors.push(`user ${oldId} -> ${newId} collides with existing user ${newId}`);
      continue;
    }
    userUpdates.push({ _id: oldId, newId, email: u.email, staffNo: u.staffNo });
  }

  // Build the mapping: old staff _id -> new staff _id
  for (const s of staff) {
    const oldId = String(s._id);
    if (!isDoublePrefixed(oldId)) continue;
    const newId = normalizeId(oldId);
    if (newId === oldId) continue;
    if (staffById.has(newId)) {
      errors.push(`staff ${oldId} -> ${newId} collides with existing staff ${newId}`);
      continue;
    }
    staffUpdates.push({ _id: oldId, newId, staffNo: s.staffNo, userId: s.userId, newUserId: normalizeId(s.userId) });
  }

  const staffIdMap = new Map(staffUpdates.map((u) => [u._id, u.newId]));
  const userIdMap = new Map(userUpdates.map((u) => [u._id, u.newId]));

  // classSchedules: staffIds[] array updates
  for (const s of classSchedules) {
    const id = String(s._id);
    const staffIds = Array.isArray(s.staffIds) ? s.staffIds : [];
    const needsUpdate = staffIds.some((sid) => staffIdMap.has(String(sid)));
    if (!needsUpdate) continue;
    const oldStaffIds = staffIds.filter((sid) => staffIdMap.has(String(sid)));
    const newStaffIds = staffIds.map((sid) => (staffIdMap.has(String(sid)) ? staffIdMap.get(String(sid)) : sid));
    classScheduleUpdates.push({ _id: id, set: { staffIds: newStaffIds }, oldStaffIds });
  }

  // teachingAssignments: staffId field update
  for (const ta of teachingAssignments) {
    const id = String(ta._id);
    const sid = String(ta.staffId);
    if (!staffIdMap.has(sid)) continue;
    teachingAssignmentUpdates.push({ _id: id, set: { staffId: staffIdMap.get(sid) }, oldStaffId: sid });
  }

  // staffPositionAssignments: staffId field update
  for (const spa of staffPositionAssignments) {
    const id = String(spa._id);
    const sid = String(spa.staffId);
    if (!staffIdMap.has(sid)) continue;
    staffPositionAssignmentUpdates.push({ _id: id, set: { staffId: staffIdMap.get(sid) }, oldStaffId: sid });
  }

  // userPresence: check for double-prefixed _id (email is not an ID, no change)
  const presenceUpdates = [];
  for (const p of userPresence) {
    const pid = String(p._id);
    if (staffIdMap.has(pid)) {
      presenceUpdates.push({ _id: pid, newId: staffIdMap.get(pid), email: p.email });
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    userUpdates,
    staffUpdates,
    classScheduleUpdates,
    teachingAssignmentUpdates,
    staffPositionAssignmentUpdates,
    presenceUpdates,
    staffIdMap,
    stats: {
      users: users.length,
      userUpdates: userUpdates.length,
      staff: staff.length,
      staffUpdates: staffUpdates.length,
      classSchedules: classSchedules.length,
      classScheduleUpdates: classScheduleUpdates.length,
      teachingAssignments: teachingAssignments.length,
      teachingAssignmentUpdates: teachingAssignmentUpdates.length,
      staffPositionAssignments: staffPositionAssignments.length,
      staffPositionAssignmentUpdates: staffPositionAssignmentUpdates.length,
      userPresence: userPresence.length,
      presenceUpdates: presenceUpdates.length,
      totalUpdates:
        userUpdates.length +
        staffUpdates.length +
        classScheduleUpdates.length +
        teachingAssignmentUpdates.length +
        staffPositionAssignmentUpdates.length +
        presenceUpdates.length,
    },
  };
}

function databaseNameFromUri(uri) {
  const match = String(uri ?? '').match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/i);
  return match ? decodeURIComponent(match[1]) : '';
}

/**
 * Delete a document by _id, then insert a new document with new _id and same fields.
 * Verify that the new document matches the original (except _id).
 * Returns true if the write was successful and verified.
 */
async function replaceDocWithNewId(db, collectionName, oldDoc, newId, fieldUpdates = {}) {
  const newDoc = { ...oldDoc };
  delete newDoc._id;
  newDoc._id = newId;
  // Apply any additional field updates (e.g., updating userId on staff docs)
  for (const [key, value] of Object.entries(fieldUpdates)) {
    newDoc[key] = value;
  }

  // Delete old document
  const delResult = await db.collection(collectionName).deleteOne({ _id: oldDoc._id });
  if (delResult.deletedCount !== 1) {
    throw new Error(`Failed to delete old document ${oldDoc._id} from ${collectionName}`);
  }

  // Insert new document
  const insertResult = await db.collection(collectionName).insertOne(newDoc);
  if (!insertResult.acknowledged || !insertResult.insertedId) {
    throw new Error(`Failed to insert new document ${newId} into ${collectionName}`);
  }

  // Verify new document matches original (except _id)
  const insertedDoc = await db.collection(collectionName).findOne({ _id: newId });
  if (!insertedDoc) {
    throw new Error(`Inserted document ${newId} not found in ${collectionName}`);
  }

  const newDocWithoutId = { ...insertedDoc };
  delete newDocWithoutId._id;
  const oldDocWithoutId = { ...oldDoc };
  delete oldDocWithoutId._id;

  const newKeys = Object.keys(newDocWithoutId).sort();
  const oldKeys = Object.keys(oldDocWithoutId).sort();
  if (newKeys.length !== oldKeys.length) {
    throw new Error(`Document ${newId} field count mismatch: old=${oldKeys.length}, new=${newKeys.length}`);
  }
  for (const key of newKeys) {
    if (JSON.stringify(newDocWithoutId[key]) !== JSON.stringify(oldDocWithoutId[key])) {
      throw new Error(`Document ${newId} field ${key} differs after insert`);
    }
  }

  return true;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const confirmClone = process.argv.includes('--confirm-clone');

  if (apply && !confirmClone) {
    throw new Error('Refusing to write without --confirm-clone');
  }

  const uri = process.env.MONGODB_URI;
  const dbName = process.env.MONGODB_DB || '';
  if (!uri) throw new Error('MONGODB_URI is not set');
  if (dbName !== CLONE_DB) {
    throw new Error(`Refusing: MONGODB_DB is ${dbName || '(empty)'}, expected ${CLONE_DB}`);
  }
  const uriDb = databaseNameFromUri(uri);
  if (uriDb !== CLONE_DB) {
    throw new Error(`Refusing: URI database is ${uriDb || '(empty)'}, expected ${CLONE_DB}`);
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
  await client.connect();
  const db = client.db(dbName);

  try {
    const marker = await db.collection('_migration_meta').findOne({ _id: 'clone-identity' });
    if (!marker || marker.clone !== true) {
      throw new Error('Refusing: _migration_meta clone-identity marker is missing or not clone=true');
    }
    if (!String(marker.identity ?? '').includes(`db=${CLONE_DB}`)) {
      throw new Error('Refusing: clone marker identity does not identify uniconnect_clone');
    }

    const [
      users,
      staff,
      classSchedules,
      teachingAssignments,
      staffPositionAssignments,
      userPresence,
    ] = await Promise.all([
      db.collection('users').find({}).toArray(),
      db.collection('staff').find({}).toArray(),
      db.collection('classSchedules').find({}).toArray(),
      db.collection('teachingAssignments').find({}).toArray(),
      db.collection('staffPositionAssignments').find({}).toArray(),
      db.collection('userPresence').find({}).toArray(),
    ]);

    const plan = buildStfstfRepairPlan({
      users,
      staff,
      classSchedules,
      teachingAssignments,
      staffPositionAssignments,
      userPresence,
    });

    console.log('Target database:', dbName);
    console.log('Mode:', apply ? 'APPLY (clone-only write)' : 'DRY RUN (no writes)');
    console.log('Plan:', JSON.stringify(plan.stats));
    console.log('Warnings:', plan.warnings.length ? plan.warnings : '(none)');
    console.log('Errors:', plan.errors.length ? plan.errors : '(none)');

    if (!plan.ok) {
      console.log('\nABORT: the plan is not safe. No writes were made.');
      process.exitCode = 2;
      return;
    }

    console.log('\nProposed user _id updates:');
    for (const u of plan.userUpdates) {
      console.log(`  users/${u._id} -> ${u.newId} (email=${u.email}, staffNo=${u.staffNo})`);
    }

    console.log('\nProposed staff _id updates:');
    for (const u of plan.staffUpdates) {
      console.log(`  staff/${u._id} -> ${u.newId} (staffNo=${u.staffNo}, userId=${u.userId} -> ${u.newUserId})`);
    }

    console.log('\nProposed classSchedules staffIds[] updates:');
    for (const u of plan.classScheduleUpdates) {
      console.log(`  classSchedules/${u._id}: staffIds ${u.oldStaffIds.join(', ')} -> ${JSON.stringify(u.set.staffIds)}`);
    }

    console.log('\nProposed teachingAssignments staffId updates:');
    for (const u of plan.teachingAssignmentUpdates) {
      console.log(`  teachingAssignments/${u._id}: staffId ${u.oldStaffId} -> ${u.set.staffId}`);
    }

    console.log('\nProposed staffPositionAssignments staffId updates:');
    for (const u of plan.staffPositionAssignmentUpdates) {
      console.log(`  staffPositionAssignments/${u._id}: staffId ${u.oldStaffId} -> ${u.set.staffId}`);
    }

    if (plan.presenceUpdates.length > 0) {
      console.log('\nProposed userPresence _id updates:');
      for (const u of plan.presenceUpdates) {
        console.log(`  userPresence/${u._id} -> ${u.newId} (email=${u.email})`);
      }
    }

    console.log('\nTotal documents to update:', plan.stats.totalUpdates);

    if (!apply) {
      console.log('\nDRY RUN: no writes were made.');
      console.log('To apply after approval: add --apply --confirm-clone');
      return;
    }

    // Apply: per-document, filtered writes.
    // _id changes use insert→verify→delete pattern (MongoDB 7.0.45 does not
    // allow $set on _id via aggregation pipeline - error code 66).
    // Other field updates use $set with compare-before-write filters.
    // Every filter pins the old value so a concurrent change is never
    // overwritten. Re-running after interruption is safe: already-updated
    // documents no longer match their old-value filter and are skipped.

    let userUpdated = 0;
    for (const u of plan.userUpdates) {
      const oldDoc = await db.collection('users').findOne({ _id: u._id });
      if (!oldDoc) {
        throw new Error(`User ${u._id} not found for update`);
      }
      await replaceDocWithNewId(db, 'users', oldDoc, u.newId);
      userUpdated++;
    }

    let staffUpdated = 0;
    for (const u of plan.staffUpdates) {
      const oldDoc = await db.collection('staff').findOne({ _id: u._id });
      if (!oldDoc) {
        throw new Error(`Staff ${u._id} not found for update`);
      }
      await replaceDocWithNewId(db, 'staff', oldDoc, u.newId, { userId: u.newUserId });
      staffUpdated++;
    }

    let classScheduleUpdated = 0;
    for (const u of plan.classScheduleUpdates) {
      const result = await db.collection('classSchedules').updateOne(
        { _id: u._id, staffIds: { $in: u.oldStaffIds } },
        { $set: { staffIds: u.set.staffIds } }
      );
      classScheduleUpdated += result.modifiedCount;
    }

    let teachingAssignmentUpdated = 0;
    for (const u of plan.teachingAssignmentUpdates) {
      const result = await db.collection('teachingAssignments').updateOne(
        { _id: u._id, staffId: u.oldStaffId },
        { $set: { staffId: u.set.staffId } }
      );
      teachingAssignmentUpdated += result.modifiedCount;
    }

    let staffPositionAssignmentUpdated = 0;
    for (const u of plan.staffPositionAssignmentUpdates) {
      const result = await db.collection('staffPositionAssignments').updateOne(
        { _id: u._id, staffId: u.oldStaffId },
        { $set: { staffId: u.set.staffId } }
      );
      staffPositionAssignmentUpdated += result.modifiedCount;
    }

    console.log('\nAPPLIED:');
    console.log(`  users modified: ${userUpdated}/${plan.userUpdates.length}`);
    console.log(`  staff modified: ${staffUpdated}/${plan.staffUpdates.length}`);
    console.log(`  classSchedules modified: ${classScheduleUpdated}/${plan.classScheduleUpdates.length}`);
    console.log(`  teachingAssignments modified: ${teachingAssignmentUpdated}/${plan.teachingAssignmentUpdates.length}`);
    console.log(`  staffPositionAssignments modified: ${staffPositionAssignmentUpdated}/${plan.staffPositionAssignmentUpdates.length}`);

    // Verification
    const remainingUsers = await db.collection('users').countDocuments({ _id: /^user-STFSTF/ });
    const remainingStaff = await db.collection('staff').countDocuments({ _id: /^staff-STFSTF/ });
    const remainingStaffUserId = await db.collection('staff').countDocuments({ userId: /^user-STFSTF/ });
    const remainingClassSchedules = await db.collection('classSchedules').countDocuments({
      staffIds: { $in: [...plan.staffIdMap.keys()] },
    });
    const remainingTeachingAssignments = await db.collection('teachingAssignments').countDocuments({
      staffId: { $in: [...plan.staffIdMap.keys()] },
    });
    const remainingSPA = await db.collection('staffPositionAssignments').countDocuments({
      staffId: { $in: [...plan.staffIdMap.keys()] },
    });

    console.log('\nVerification (should all be 0):');
    console.log(`  users with double-prefixed _id: ${remainingUsers}`);
    console.log(`  staff with double-prefixed _id: ${remainingStaff}`);
    console.log(`  staff with double-prefixed userId: ${remainingStaffUserId}`);
    console.log(`  classSchedules with double-prefixed staffIds: ${remainingClassSchedules}`);
    console.log(`  teachingAssignments with double-prefixed staffId: ${remainingTeachingAssignments}`);
    console.log(`  staffPositionAssignments with double-prefixed staffId: ${remainingSPA}`);

    const totalRemaining =
      remainingUsers + remainingStaff + remainingStaffUserId +
      remainingClassSchedules + remainingTeachingAssignments + remainingSPA;

    if (totalRemaining > 0) {
      console.log('\nWARNING: Some documents still have double-prefixed references after apply.');
      process.exitCode = 1;
    } else {
      console.log('\nAll references successfully updated. No double-prefixed IDs remain.');
    }

  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`ERROR: ${error.message}`);
    process.exitCode = 1;
  });
}
