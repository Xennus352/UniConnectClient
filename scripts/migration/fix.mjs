// ============================================================================
// MIGRATION FIX SCRIPT -- fixes remaining issues from execute.mjs run
// 1. Create staff docs for D7.2 users that exist but lack staff records
// 2. Create student docs for D7.3 students that exist but lack student records
// 3. Fix P5 GenerationSessions by resolving staff references
// Idempotent: uses $setOnInsert with upsert
// ============================================================================

import pg from 'pg';
import { MongoClient } from 'mongodb';
import { userId as deriveUserId, userSlugForStaff, staffId } from './derive.mjs';

const { Client } = pg;
const SOURCE_URI = process.env.NEON_DATABASE_URL;
const TARGET_URI = process.env.MONGODB_URI;
const TARGET_DB = process.env.MONGODB_DB || 'uniconnect_clone';

async function main() {
  const source = new Client({ connectionString: SOURCE_URI });
  const target = new MongoClient(TARGET_URI, { serverSelectionTimeoutMS: 10000 });
  await source.connect();
  await target.connect();
  const db = target.db(TARGET_DB);

  function q(sql) { return source.query(sql).then(r => r.rows); }

  const [
    sourceUsers, sourceStaff, sourceStudents, sourceUnits,
    sourceMajors, sourceGenSessions, sourceRoles,
  ] = await Promise.all([
    q('SELECT * FROM users ORDER BY user_id'),
    q('SELECT * FROM staff ORDER BY staff_no'),
    q('SELECT * FROM students ORDER BY roll_no'),
    q('SELECT * FROM organizational_units ORDER BY unit_code'),
    q('SELECT * FROM majors ORDER BY major_id'),
    q('SELECT * FROM generation_sessions ORDER BY generation_id'),
    q('SELECT * FROM roles ORDER BY role_id'),
  ]);

  const targetUsers = await db.collection('users').find({}).toArray();
  const targetStaff = await db.collection('staff').find({}).toArray();
  const targetStudents = await db.collection('students').find({}).toArray();
  const targetMajors = await db.collection('majors').find({}).toArray();
  const targetUnits = await db.collection('organizationalUnits').find({}).toArray();

  const targetUserEmails = new Set(targetUsers.map(u => String(u.email).toLowerCase()));
  const targetStaffNos = new Set(targetStaff.map(s => String(s.staffNo)));
  const targetStaffIds = new Set(targetStaff.map(s => String(s._id)));
  const targetRollNos = new Set(targetStudents.map(s => String(s.rollNo)));
  const targetStudentIds = new Set(targetStudents.map(s => String(s._id)));
  const targetUnitCodes = new Map(targetUnits.map(u => [String(u.unitCode), String(u._id)]));

  const UNIT_CROSSWALK = {
    DA: 'ADMIN', DF: 'FINANCE', DSA: 'STUDENT_AFFAIRS', DNS: 'DNS',
    NL: 'DNL', FC: 'FC', FCS: 'FCS', FCST: 'FCST', FIS: 'FIS', ITSM: 'ITSM',
  };
  const unitTargetIdByCode = {};
  for (const [srcCode, targetCode] of Object.entries(UNIT_CROSSWALK)) {
    const targetId = targetUnitCodes.get(targetCode);
    if (targetId) unitTargetIdByCode[srcCode] = targetId;
  }

  const staffByUserId = new Map();
  for (const s of sourceStaff) staffByUserId.set(String(s.user_id), s);

  const studentByUserId = new Map();
  for (const s of sourceStudents) studentByUserId.set(String(s.user_id), s);

  console.log('=== FIX SCRIPT ===');
  console.log(`Target users: ${targetUsers.length}, staff: ${targetStaff.length}, students: ${targetStudents.length}`);

  // ============================================================================
  // FIX 1: Create staff docs for existing users that lack them
  // ============================================================================
  console.log('\n--- Fix 1: Staff docs for existing users ---');
  let staffInserted = 0, staffSkipped = 0, staffFailed = 0;
  const staffHandle = db.collection('staff');

  for (const u of sourceUsers) {
    const role = sourceRoles.find(r => String(r.role_id) === String(u.role_id))?.role_name || '';
    if (role !== 'STAFF') continue;
    const profile = staffByUserId.get(String(u.user_id));
    if (!profile) continue;

    const staffNo = String(profile.staff_no);
    const userId = deriveUserId(userSlugForStaff(staffNo));

    const targetUser = targetUsers.find(tu =>
      String(tu._id) === userId || String(tu.email).toLowerCase() === String(u.email).toLowerCase()
    );
    if (!targetUser) continue;

    if (targetStaffNos.has(staffNo) || targetStaffIds.has(staffId(staffNo))) {
      staffSkipped++;
      continue;
    }

    const unitCode = profile.unit_id ? sourceUnits.find(su => String(su.unit_id) === String(profile.unit_id))?.unit_code : null;
    const targetUnitId = unitCode && unitTargetIdByCode[unitCode] ? unitTargetIdByCode[unitCode] : null;

    const staffDoc = {
      _id: 'staff-STF' + staffNo,
      staffNo: staffNo,
      staffName: profile.staff_name || u.email,
      userId: userId,
    };
    if (targetUnitId) staffDoc.unitId = targetUnitId;
    if (profile.phone_no) staffDoc.phoneNo = profile.phone_no;
    if (profile.address) staffDoc.address = profile.address;
    if (profile.joined_at) staffDoc.joinedAt = new Date(profile.joined_at).toISOString();
    staffDoc.createdAt = profile.created_at ? new Date(profile.created_at) : new Date();
    staffDoc.updatedAt = profile.updated_at ? new Date(profile.updated_at) : new Date();

    try {
      await staffHandle.updateOne({ _id: staffDoc._id }, { $setOnInsert: staffDoc }, { upsert: true });
      staffInserted++;
    } catch (e) {
      staffFailed++;
      console.error('    Failed staff ' + staffNo + ': ' + e.message);
    }
  }
  console.log('  Staff inserted: ' + staffInserted + ', skipped: ' + staffSkipped + ', failed: ' + staffFailed);

  // ============================================================================
  // FIX 2: Create student docs for existing users that lack them
  // ============================================================================
  console.log('\n--- Fix 2: Student docs for existing users ---');
  let studentInserted = 0, studentSkipped = 0, studentFailed = 0;
  const studentHandle = db.collection('students');

  for (const u of sourceUsers) {
    const role = sourceRoles.find(r => String(r.role_id) === String(u.role_id))?.role_name || '';
    if (role !== 'STUDENT') continue;
    const profile = studentByUserId.get(String(u.user_id));
    if (!profile) continue;

    const rollNo = String(profile.roll_no);
    const userId = 'user-' + rollNo;

    const targetUser = targetUsers.find(tu =>
      String(tu._id) === userId || String(tu.email).toLowerCase() === String(u.email).toLowerCase()
    );
    if (!targetUser) continue;

    if (targetRollNos.has(rollNo) || targetStudentIds.has('student-' + rollNo)) {
      studentSkipped++;
      continue;
    }

    const unitCode = profile.unit_id ? sourceUnits.find(su => String(su.unit_id) === String(profile.unit_id))?.unit_code : null;
    const majorCode = profile.major_id ? sourceMajors.find(m => String(m.major_id) === String(profile.major_id))?.major_code : null;
    const targetUnitId = unitCode && unitTargetIdByCode[unitCode] ? unitTargetIdByCode[unitCode] : null;
    const targetMajorDoc = targetMajors.find(m => String(m.majorCode) === majorCode);
    const targetMajorId = targetMajorDoc ? String(targetMajorDoc._id) : null;

    const studentDoc = {
      _id: 'student-' + rollNo,
      rollNo: rollNo,
      studentName: profile.student_name || u.email,
      userId: userId,
    };
    if (targetUnitId) studentDoc.unitId = targetUnitId;
    if (targetMajorId) studentDoc.majorId = targetMajorId;
    if (profile.phone_no) studentDoc.phoneNo = profile.phone_no;
    if (profile.address) studentDoc.address = profile.address;
    studentDoc.createdAt = profile.created_at ? new Date(profile.created_at) : new Date();
    studentDoc.updatedAt = profile.updated_at ? new Date(profile.updated_at) : new Date();

    try {
      await studentHandle.updateOne({ _id: studentDoc._id }, { $setOnInsert: studentDoc }, { upsert: true });
      studentInserted++;
    } catch (e) {
      studentFailed++;
      console.error('    Failed student ' + rollNo + ': ' + e.message);
    }
  }
  console.log('  Students inserted: ' + studentInserted + ', skipped: ' + studentSkipped + ', failed: ' + studentFailed);

  // ============================================================================
  // FIX 3: P5 GenerationSessions - resolve staff references
  // ============================================================================
  console.log('\n--- Fix 3: P5 GenerationSessions ---');
  const targetStaff2 = await db.collection('staff').find({}).toArray();
  const targetStaffByNo = new Map();
  for (const s of targetStaff2) targetStaffByNo.set(String(s.staffNo), String(s._id));

  const staffNoBySourceId = new Map();
  for (const s of sourceStaff) staffNoBySourceId.set(String(s.staff_id), String(s.staff_no));

  const targetGS = await db.collection('generationSessions').find({}).toArray();
  const targetGSIds = new Set(targetGS.map(g => String(g._id)));

  let gsInserted = 0, gsDeferred = 0, gsFailed = 0;
  const gsHandle = db.collection('generationSessions');

  for (const gs of sourceGenSessions) {
    const docId = 'gs-' + String(gs.generation_id);
    if (targetGSIds.has(docId)) { gsDeferred++; continue; }

    const staffNo = staffNoBySourceId.get(String(gs.generated_by_staff_id));
    if (!staffNo) { gsDeferred++; continue; }

    const targetStaffId = targetStaffByNo.get(staffNo);
    if (!targetStaffId) { gsDeferred++; continue; }

    try {
      await gsHandle.updateOne(
        { _id: docId },
        { $setOnInsert: {
          _id: docId,
          termId: String(gs.term_id),
          generatedByStaffId: targetStaffId,
          status: gs.status || 'pending',
          startedAt: gs.started_at ? new Date(gs.started_at) : null,
          publishedAt: gs.published_at ? new Date(gs.published_at) : null,
          finishedAt: gs.finished_at ? new Date(gs.finished_at) : null,
          createdAt: gs.created_at ? new Date(gs.created_at) : new Date(),
          scopeJson: gs.scope_json || {},
          failureReport: gs.failure_report || null,
          neonGenerationId: String(gs.generation_id),
        } },
        { upsert: true }
      );
      gsInserted++;
    } catch (e) {
      if (e.code === 11000) { gsDeferred++; } else { gsFailed++; console.error('    GS failed: ' + e.message); }
    }
  }
  console.log('  GenerationSessions inserted: ' + gsInserted + ', deferred: ' + gsDeferred + ', failed: ' + gsFailed);

  // ============================================================================
  // FINAL COUNTS
  // ============================================================================
  console.log('\n=== FINAL COUNTS ===');
  for (const col of ['users', 'staff', 'students', 'generationSessions', 'teachingAssignmentGroups']) {
    const count = await db.collection(col).estimatedDocumentCount();
    console.log('  ' + col.padEnd(25) + count);
  }

  await source.end();
  await target.close();
}

main().catch(e => { console.error('FATAL:', e); process.exit(1); });
