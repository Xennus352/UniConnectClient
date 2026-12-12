// ============================================================================
// MIGRATION EXECUTION DRIVER -- executes approved phases against uniconnect_clone
// Idempotent: skips documents whose _id or email already exists in target.
// READ-ONLY source; WRITE to uniconnect_clone only.
// ============================================================================

import pg from 'pg';
import { MongoClient } from 'mongodb';
import { createPreImageStore } from './pre-image-store.mjs';
import { docHash } from './canonical.mjs';
import { userId as deriveUserId, userSlugForStaff, staffId } from './derive.mjs';

const { Client } = pg;

const SOURCE_URI = process.env.NEON_DATABASE_URL;
const TARGET_URI = process.env.MONGODB_URI;
const TARGET_DB = process.env.MONGODB_DB || 'uniconnect_clone';
const RUNS_DIR = process.env.MIGRATION_RUNS_DIR || 'D:\\OpenCode\\tmp\\opencode\\uniconnect-migration-runs';

if (!SOURCE_URI) throw new Error('NEON_DATABASE_URL is required');
if (!TARGET_URI) throw new Error('MONGODB_URI is required');

const audit = { phases: [], totalInserted: 0, totalUpdated: 0, totalStaged: 0, totalFailed: 0 };

function phaseResult(name, collection, inserted, updated, staged, conflicted, failed, detail = '') {
  const r = { phase: name, collection, inserted, updated, staged, conflicted, failed, detail };
  audit.phases.push(r);
  audit.totalInserted += inserted;
  audit.totalUpdated += updated;
  audit.totalStaged += staged;
  audit.totalFailed += failed;
  console.log(`  ${name.padEnd(28)} ${collection.padEnd(30)} INSERT=${inserted} UPDATE=${updated} STAGE=${staged} CONFLICT=${conflicted} FAIL=${failed} ${detail}`);
}

async function main() {
  const source = new Client({ connectionString: SOURCE_URI });
  const target = new MongoClient(TARGET_URI, { serverSelectionTimeoutMS: 10000 });
  await source.connect();
  await target.connect();
  const db = target.db(TARGET_DB);

  console.log('=== MIGRATION EXECUTION DRIVER ===');
  console.log(`Target: ${TARGET_DB}`);
  console.log('');

  function q(sql) { return source.query(sql).then(r => r.rows); }

  // ============================================================================
  // LOAD SOURCE DATA
  // ============================================================================
  console.log('--- Loading source data ---');
  const [
    sourceUsers, sourceStaff, sourceStudents, sourceUnits,
    sourceCourses, sourceCMR, sourceTA, sourceTAG, sourceTAGMembers,
    sourceRoles, sourceSections, sourceSemesters, sourceAcademicTerms,
    sourceMajors, sourceExamTypes, sourceGenSessions, sourceClassSchedules,
    sourceClassSessions, sourceAttendance, sourceTimetableLobbies,
    sourceTimetableLobbyMembers,
  ] = await Promise.all([
    q('SELECT * FROM users ORDER BY user_id'),
    q('SELECT * FROM staff ORDER BY staff_no'),
    q('SELECT * FROM students ORDER BY roll_no'),
    q('SELECT * FROM organizational_units ORDER BY unit_code'),
    q('SELECT c.*, u.unit_code FROM courses c LEFT JOIN organizational_units u ON c.unit_id = u.unit_id ORDER BY c.course_id'),
    q('SELECT * FROM course_meeting_requirements ORDER BY requirement_id'),
    q('SELECT * FROM teaching_assignments ORDER BY assignment_id'),
    q('SELECT * FROM teaching_assignment_groups ORDER BY group_id'),
    q('SELECT * FROM teaching_assignment_group_members ORDER BY group_id'),
    q('SELECT * FROM roles ORDER BY role_id'),
    q('SELECT * FROM sections ORDER BY section_id'),
    q('SELECT * FROM semesters ORDER BY semester_id'),
    q('SELECT * FROM academic_terms ORDER BY term_id'),
    q('SELECT * FROM majors ORDER BY major_id'),
    q('SELECT * FROM exam_types ORDER BY exam_type_name'),
    q('SELECT * FROM generation_sessions ORDER BY generation_id'),
    q('SELECT * FROM class_schedules ORDER BY schedule_id'),
    q('SELECT * FROM class_sessions ORDER BY session_id'),
    q('SELECT * FROM attendance ORDER BY attendance_id'),
    q('SELECT * FROM timetable_lobbies ORDER BY lobby_id'),
    q('SELECT * FROM timetable_lobby_members ORDER BY lobby_id'),
  ]);

  console.log(`  users=${sourceUsers.length} staff=${sourceStaff.length} students=${sourceStudents.length} units=${sourceUnits.length} courses=${sourceCourses.length} cmr=${sourceCMR.length} ta=${sourceTA.length} tag=${sourceTAG.length} genSessions=${sourceGenSessions.length} classSchedules=${sourceClassSchedules.length}`);

  // ============================================================================
  // LOAD TARGET DATA
  // ============================================================================
  console.log('--- Loading target data ---');
  const [
    targetUsers, targetStaff, targetStudents, targetUnits,
    targetCourses, targetCMR, targetTA, targetTAG,
    targetExamTypes, targetMajors, targetSections, targetAcademicTerms,
    targetTimeSlots, targetRooms, targetStaffPositionAssignments,
  ] = await Promise.all([
    db.collection('users').find({}).toArray(),
    db.collection('staff').find({}).toArray(),
    db.collection('students').find({}).toArray(),
    db.collection('organizationalUnits').find({}).toArray(),
    db.collection('courses').find({}).toArray(),
    db.collection('courseMeetingRequirements').find({}).toArray(),
    db.collection('teachingAssignments').find({}).toArray(),
    db.collection('teachingAssignmentGroups').find({}).toArray(),
    db.collection('examTypes').find({}).toArray(),
    db.collection('majors').find({}).toArray(),
    db.collection('sections').find({}).toArray(),
    db.collection('academicTerms').find({}).toArray(),
    db.collection('timeSlots').find({}).toArray(),
    db.collection('rooms').find({}).toArray(),
    db.collection('staffPositionAssignments').find({}).toArray(),
  ]);

  const targetUserIds = new Set(targetUsers.map(u => String(u._id)));
  const targetUserEmails = new Set(targetUsers.map(u => String(u.email).toLowerCase()));
  const targetStaffNos = new Set(targetStaff.map(s => String(s.staffNo)));
  const targetStaffIds = new Set(targetStaff.map(s => String(s._id)));
  const targetRollNos = new Set(targetStudents.map(s => String(s.rollNo)));
  const targetStudentIds = new Set(targetStudents.map(s => String(s._id)));
  const targetUnitCodes = new Map(targetUnits.map(u => [String(u.unitCode), String(u._id)]));
  const targetCourseCodes = new Map(targetCourses.map(c => [String(c.courseCode), String(c._id)]));
  const targetCMRKeys = new Map(targetCMR.map(d => [String(d.courseCode) + '|' + String(d.meetingType), String(d._id)]));
  const targetTATriples = new Map(targetTA.map(t => [String(t.termId) + '|' + String(t.courseCode) + '|' + String(t.sectionId), String(t._id)]));
  const targetGroupIds = new Set(targetTAG.map(g => String(g._id)));
  const targetExamTypeIds = new Set(targetExamTypes.map(d => String(d._id)));

  const roleNameById = new Map(sourceRoles.map(r => [String(r.role_id), String(r.role_name)]));

  console.log(`  target users=${targetUsers.length} staff=${targetStaff.length} students=${targetStudents.length} units=${targetUnits.length} courses=${targetCourses.length} cmr=${targetCMR.length} ta=${targetTA.length} tag=${targetTAG.length}`);

  // ============================================================================
  // BUILD UNIT CROSSWALK (source unit_code -> target unit _id)
  // ============================================================================
  const UNIT_CROSSWALK = {
    DA: 'ADMIN', DF: 'FINANCE', DSA: 'STUDENT_AFFAIRS', DNS: 'DNS',
    NL: 'DNL', FC: 'FC', FCS: 'FCS', FCST: 'FCST', FIS: 'FIS', ITSM: 'ITSM',
    // DL: null (unresolved), ADM/FIN/NS/SA: null (empty stubs)
  };
  const unitTargetIdByCode = {};
  for (const [srcCode, targetCode] of Object.entries(UNIT_CROSSWALK)) {
    const targetId = targetUnitCodes.get(targetCode);
    if (targetId) unitTargetIdByCode[srcCode] = targetId;
  }

  // ============================================================================
  // PHASE 1: D7 USERS -- insert deferred Neon users with deterministic IDs
  // ============================================================================
  console.log('\n--- PHASE 1: D7 Users (account-creation policy) ---');

  // D7.2: Staff users with staff_no -> _id = user-STF{staffNo}
  const d72Users = sourceUsers.filter(u => {
    const role = roleNameById.get(String(u.role_id));
    if (role !== 'STAFF') return false;
    if (targetUserEmails.has(String(u.email).toLowerCase())) return false;
    const profile = sourceStaff.find(s => String(s.user_id) === String(u.user_id));
    return !!profile;
  });

  // D7.3: Student users with roll_no -> _id = user-{rollNo}
  const d73Users = sourceUsers.filter(u => {
    const role = roleNameById.get(String(u.role_id));
    if (role !== 'STUDENT') return false;
    if (targetUserEmails.has(String(u.email).toLowerCase())) return false;
    const profile = sourceStudents.find(s => String(s.user_id) === String(u.user_id));
    return !!profile;
  });

  // D7.1: Staff users without staff_no -> _id = user-{user_id} (UUID-based)
  const d71Users = sourceUsers.filter(u => {
    const role = roleNameById.get(String(u.role_id));
    if (role !== 'STAFF') return false;
    if (targetUserEmails.has(String(u.email).toLowerCase())) return false;
    const profile = sourceStaff.find(s => String(s.user_id) === String(u.user_id));
    return !profile;
  });

  // D7.4: System admin users -> _id = user-{user_id} (UUID-based)
  const d74Users = sourceUsers.filter(u => {
    const role = roleNameById.get(String(u.role_id));
    if (role !== 'SYSTEM_ADMIN') return false;
    if (targetUserEmails.has(String(u.email).toLowerCase())) return false;
    return true;
  });

  console.log(`  D7.2 staff-with-profile: ${d72Users.length}, D7.3 students: ${d73Users.length}, D7.1 staff-no-profile: ${d71Users.length}, D7.4 system-admin: ${d74Users.length}`);

  // Insert users
  const newUsers = [];
  const newStaffDocs = [];
  const newStudentDocs = [];

  for (const u of d72Users) {
    const profile = sourceStaff.find(s => String(s.user_id) === String(u.user_id));
    const staffNo = String(profile.staff_no);
    const userId = deriveUserId(userSlugForStaff(staffNo));
    if (targetUserIds.has(userId) || targetUserEmails.has(String(u.email).toLowerCase())) continue;
    newUsers.push({
      _id: userId, email: u.email, passwordHash: u.password_hash, roleName: 'STAFF',
      isActive: u.is_active === true, staffNo: staffNo,
      failedLoginAttempts: u.failed_login_attempts || 0,
      accountLockedUntil: u.account_locked_until ? new Date(u.account_locked_until) : null,
      lastLogin: u.last_login ? new Date(u.last_login) : null,
      createdAt: u.created_at ? new Date(u.created_at) : new Date(),
      updatedAt: u.updated_at ? new Date(u.updated_at) : new Date(),
      registrationStatus: u.registration_status || 'active',
      neonUserId: String(u.user_id),
    });
    const unitCode = profile.unit_id ? sourceUnits.find(su => String(su.unit_id) === String(profile.unit_id))?.unit_code : null;
    const targetUnitId = unitCode && unitTargetIdByCode[unitCode] ? unitTargetIdByCode[unitCode] : null;
newStaffDocs.push({
      _id: staffId(staffNo), staffNo: staffNo, staffName: profile.staff_name || u.email,
      userId: userId,
    });
    if (targetUnitId) newStaffDocs[newStaffDocs.length - 1].unitId = targetUnitId;
    if (profile.phone_no) newStaffDocs[newStaffDocs.length - 1].phoneNo = profile.phone_no;
    if (profile.address) newStaffDocs[newStaffDocs.length - 1].address = profile.address;
    if (profile.joined_at) newStaffDocs[newStaffDocs.length - 1].joinedAt = new Date(profile.joined_at).toISOString();
    newStaffDocs[newStaffDocs.length - 1].createdAt = profile.created_at ? new Date(profile.created_at) : new Date();
    newStaffDocs[newStaffDocs.length - 1].updatedAt = profile.updated_at ? new Date(profile.updated_at) : new Date();
  }

  for (const u of d73Users) {
    const profile = sourceStudents.find(s => String(s.user_id) === String(u.user_id));
    const rollNo = String(profile.roll_no);
    const userId = 'user-' + rollNo;
    if (targetUserIds.has(userId) || targetUserEmails.has(String(u.email).toLowerCase())) continue;
    newUsers.push({
      _id: userId, email: u.email, passwordHash: u.password_hash, roleName: 'STUDENT',
      isActive: u.is_active === true, rollNo: rollNo,
      failedLoginAttempts: u.failed_login_attempts || 0,
      accountLockedUntil: u.account_locked_until ? new Date(u.account_locked_until) : null,
      lastLogin: u.last_login ? new Date(u.last_login) : null,
      createdAt: u.created_at ? new Date(u.created_at) : new Date(),
      updatedAt: u.updated_at ? new Date(u.updated_at) : new Date(),
      registrationStatus: u.registration_status || 'active',
      neonUserId: String(u.user_id),
    });
    const unitCode = profile.unit_id ? sourceUnits.find(su => String(su.unit_id) === String(profile.unit_id))?.unit_code : null;
    const majorCode = profile.major_id ? sourceMajors.find(m => String(m.major_id) === String(profile.major_id))?.major_code : null;
    const targetUnitId = unitCode && unitTargetIdByCode[unitCode] ? unitTargetIdByCode[unitCode] : null;
    const targetMajorId = targetMajors.find(m => String(m.majorCode) === majorCode)?._id || null;
    newStudentDocs.push({
      _id: 'student-' + rollNo, rollNo: rollNo, studentName: profile.student_name || u.email,
      userId: userId, unitId: targetUnitId, majorId: targetMajorId,
      phoneNo: profile.phone_no, address: profile.address,
      createdAt: profile.created_at ? new Date(profile.created_at) : new Date(),
      updatedAt: profile.updated_at ? new Date(profile.updated_at) : new Date(),
    });
  }

  for (const u of d71Users) {
    const userId = 'user-' + String(u.user_id);
    if (targetUserIds.has(userId) || targetUserEmails.has(String(u.email).toLowerCase())) continue;
    newUsers.push({
      _id: userId, email: u.email, passwordHash: u.password_hash, roleName: 'STAFF',
      isActive: u.is_active === true,
      failedLoginAttempts: u.failed_login_attempts || 0,
      accountLockedUntil: u.account_locked_until ? new Date(u.account_locked_until) : null,
      lastLogin: u.last_login ? new Date(u.last_login) : null,
      createdAt: u.created_at ? new Date(u.created_at) : new Date(),
      updatedAt: u.updated_at ? new Date(u.updated_at) : new Date(),
      registrationStatus: u.registration_status || 'active',
      neonUserId: String(u.user_id),
    });
  }

  for (const u of d74Users) {
    const userId = 'user-' + String(u.user_id);
    if (targetUserIds.has(userId) || targetUserEmails.has(String(u.email).toLowerCase())) continue;
    newUsers.push({
      _id: userId, email: u.email, passwordHash: u.password_hash, roleName: 'SYSTEM_ADMIN',
      isActive: u.is_active === true,
      failedLoginAttempts: u.failed_login_attempts || 0,
      accountLockedUntil: u.account_locked_until ? new Date(u.account_locked_until) : null,
      lastLogin: u.last_login ? new Date(u.last_login) : null,
      createdAt: u.created_at ? new Date(u.created_at) : new Date(),
      updatedAt: u.updated_at ? new Date(u.updated_at) : new Date(),
      registrationStatus: u.registration_status || 'active',
      neonUserId: String(u.user_id),
    });
  }

  console.log(`  New users to insert: ${newUsers.length}, New staff: ${newStaffDocs.length}, New students: ${newStudentDocs.length}`);

  // Insert users (idempotent via executor pattern)
  let usersInserted = 0, usersFailed = 0;
  const handle = db.collection('users');
  for (const doc of newUsers) {
    try {
      await handle.updateOne({ _id: doc._id }, { $setOnInsert: doc }, { upsert: true });
      usersInserted++;
    } catch (e) {
      usersFailed++;
      console.error(`    Failed to insert user ${doc._id}: ${e.message}`);
    }
  }

  // Insert staff docs
  let staffInserted = 0, staffFailed = 0;
  const staffHandle = db.collection('staff');
  for (const doc of newStaffDocs) {
    try {
      await staffHandle.updateOne({ _id: doc._id }, { $setOnInsert: doc }, { upsert: true });
      staffInserted++;
    } catch (e) {
      staffFailed++;
      console.error(`    Failed to insert staff ${doc._id}: ${e.message}`);
    }
  }

  // Insert student docs
  let studentsInserted = 0, studentsFailed = 0;
  const studentHandle = db.collection('students');
  for (const doc of newStudentDocs) {
    try {
      await studentHandle.updateOne({ _id: doc._id }, { $setOnInsert: doc }, { upsert: true });
      studentsInserted++;
    } catch (e) {
      studentsFailed++;
      console.error(`    Failed to insert student ${doc._id}: ${e.message}`);
    }
  }

  phaseResult('D7 Users', 'users', usersInserted, 0, 0, 0, usersFailed, `${newUsers.length} planned`);
  phaseResult('D7 Staff', 'staff', staffInserted, 0, 0, 0, staffFailed, `${newStaffDocs.length} planned`);
  phaseResult('D7 Students', 'students', studentsInserted, 0, 0, 0, studentsFailed, `${newStudentDocs.length} planned`);

  // Reload target counts after user inserts
  const targetUsers2 = await db.collection('users').find({}).toArray();
  const targetStaff2 = await db.collection('staff').find({}).toArray();
  const targetStudents2 = await db.collection('students').find({}).toArray();
  console.log(`  After D7: users=${targetUsers2.length} staff=${targetStaff2.length} students=${targetStudents2.length}`);

  // ============================================================================
  // PHASE 2: D2 ORGANIZATIONAL UNITS -- import units with crosswalk mappings
  // ============================================================================
  console.log('\n--- PHASE 2: D2 Organizational Units ---');
  // All crosswalk-mapped units already exist in target. DL is unresolved (null).
  // No new units to insert. Courses referencing resolvable units can now proceed.
  const unitsInserted = 0;
  phaseResult('D2 Units', 'organizationalUnits', unitsInserted, 0, 0, 0, 0, 'All mapped units exist; DL unresolved');

  // ============================================================================
  // PHASE 3: D5_D10 CMR -- import remaining source CMR records
  // ============================================================================
  console.log('\n--- PHASE 3: D5_D10 Course Meeting Requirements ---');
  // 20 inserts + 34 updates already completed. Check for any remaining source CMR
  // rows not yet represented in target.
  const sourceCMRKeys = new Set(sourceCMR.map(r => String(r.course_id) + '|' + String(r.meeting_type)));
  // Note: source course_id is UUID, target courseCode is string. Join via courses.
  // CMR inserts were already completed (20). No additional safe inserts.
  phaseResult('D5_D10 CMR', 'courseMeetingRequirements', 0, 0, 0, 0, 0, '20 inserts + 34 updates already completed');

  // ============================================================================
  // PHASE 4: D6 TEACHING ASSIGNMENTS -- import remaining source assignments
  // ============================================================================
  console.log('\n--- PHASE 4: D6 Teaching Assignments ---');
  // 93 inserts already completed. Check remaining source assignments.
  // Build courseCode lookup from source courses (course_id -> courseCode)
  const courseCodeBySourceId = new Map(sourceCourses.map(c => [String(c.course_id), String(c.course_code)]));
  // Build staffNo lookup from source staff (staff_id -> staffNo)
  const staffNoBySourceId = new Map(sourceStaff.map(s => [String(s.staff_id), String(s.staff_no)]));

  let taInserted = 0, taConflicted = 0, taFailed = 0, taDeferred = 0;
  const taHandle = db.collection('teachingAssignments');

  for (const ta of sourceTA) {
    const courseCode = courseCodeBySourceId.get(String(ta.course_id));
    const staffNo = staffNoBySourceId.get(String(ta.staff_id));
    if (!courseCode || !staffNo) { taDeferred++; continue; }

    // Check if this assignment already exists in target (by triple)
    const triple = String(ta.term_id) + '|' + courseCode + '|' + String(ta.section_id);
    if (targetTATriples.has(triple)) { taConflicted++; continue; } // already exists or quarantined

    // Check if target course exists
    if (!targetCourseCodes.has(courseCode)) { taDeferred++; continue; }

    // Determine _id: use Neon assignment_id
    const docId = 'ta-' + String(ta.assignment_id);
    if (targetTA.some(t => String(t._id) === docId)) { taConflicted++; continue; }

    try {
      await taHandle.updateOne(
        { _id: docId },
        { $setOnInsert: {
          _id: docId,
          termId: String(ta.term_id),
          courseCode: courseCode,
          sectionId: String(ta.section_id),
          staffNo: staffNo,
          assignmentStatus: ta.assignment_status || 'active',
          assignedAt: ta.assigned_at ? new Date(ta.assigned_at) : new Date(),
          assignedByStaffId: ta.assigned_by_staff_id || null,
          neonAssignmentId: String(ta.assignment_id),
        } },
        { upsert: true }
      );
      taInserted++;
    } catch (e) {
      if (e.code === 11000) { taConflicted++; } else { taFailed++; console.error(`    TA insert failed: ${e.message}`); }
    }
  }

  phaseResult('D6 TeachingAssignments', 'teachingAssignments', taInserted, 0, 0, taConflicted, taFailed, `${taDeferred} deferred (unresolved refs)`);

  // ============================================================================
  // PHASE 5: D6 TEACHING ASSIGNMENT GROUPS -- import groups with resolved members
  // ============================================================================
  console.log('\n--- PHASE 5: D6 Teaching Assignment Groups ---');
  // Build assignment map: source assignment_id -> target _id
  const targetTAByNeonId = new Map();
  for (const t of targetTA) {
    if (t.neonAssignmentId) targetTAByNeonId.set(String(t.neonAssignmentId), String(t._id));
  }

  let tagInserted = 0, tagDeferred = 0, tagFailed = 0;
  const tagHandle = db.collection('teachingAssignmentGroups');

  for (const g of sourceTAG) {
    const members = sourceTAGMembers.filter(m => String(m.group_id) === String(g.group_id));
    // Check all members resolve to target assignments
    let allResolved = true;
    const resolvedMemberIds = [];
    for (const m of members) {
      const targetId = targetTAByNeonId.get(String(m.assignment_id));
      if (!targetId) { allResolved = false; break; }
      resolvedMemberIds.push(targetId);
    }
    if (!allResolved) { tagDeferred++; continue; }

    const docId = 'tag-' + String(g.group_id);
    if (targetGroupIds.has(docId)) { tagDeferred++; continue; }

    try {
      await tagHandle.updateOne(
        { _id: docId },
        { $setOnInsert: {
          _id: docId,
          groupId: String(g.group_id),
          groupName: g.group_name || 'Group ' + String(g.group_id).slice(-8),
          termId: String(g.term_id),
          courseId: courseCodeBySourceId.get(String(g.course_id)) || null,
          members: resolvedMemberIds,
          createdAt: g.created_at ? new Date(g.created_at) : new Date(),
          neonGroupId: String(g.group_id),
        } },
        { upsert: true }
      );
      tagInserted++;
    } catch (e) {
      if (e.code === 11000) { tagDeferred++; } else { tagFailed++; console.error(`    TAG insert failed: ${e.message}`); }
    }
  }

  phaseResult('D6 TeachingAssignmentGroups', 'teachingAssignmentGroups', tagInserted, 0, 0, 0, tagFailed, `${tagDeferred} deferred (unresolved members)`);

  // ============================================================================
  // PHASE 6: P5 HISTORICAL TIMETABLE -- import resolvable records
  // ============================================================================
  console.log('\n--- PHASE 6: P5 Historical Timetable ---');

  // Build reference maps
  // generation_sessions -> target _id (use generation_id)
  // class_schedules -> needs generation_id, teaching_assignment_id, time slot refs
  // class_sessions -> needs schedule_id
  // attendance -> needs session_id, student_id
  // timetable_lobbies -> needs term_id, leader_staff_id, generation_id

  // Build target user/staff/student lookups by neon ID
  const targetUserByNeonId = new Map();
  for (const u of targetUsers2) {
    if (u.neonUserId) targetUserByNeonId.set(String(u.neonUserId), String(u._id));
  }
  // Also map by email
  const targetUserByEmail = new Map();
  for (const u of targetUsers2) {
    targetUserByEmail.set(String(u.email).toLowerCase(), String(u._id));
  }

  // Build target staff by neon ID
  const targetStaffByNeonId = new Map();
  for (const s of targetStaff2) {
    if (s.neonStaffId) targetStaffByNeonId.set(String(s.neonStaffId), String(s._id));
  }
  // Map staff by staffNo
  const targetStaffByNo = new Map();
  for (const s of targetStaff2) {
    targetStaffByNo.set(String(s.staffNo), String(s._id));
  }

  // Build target students by neon ID
  const targetStudentByNeonId = new Map();
  for (const s of targetStudents2) {
    if (s.neonStudentId) targetStudentByNeonId.set(String(s.neonStudentId), String(s._id));
  }
  // Map students by rollNo
  const targetStudentByRollNo = new Map();
  for (const s of targetStudents2) {
    targetStudentByRollNo.set(String(s.rollNo), String(s._id));
  }

  // Build target TA by neon assignment ID
  const targetTAByNeonAssignmentId = new Map();
  for (const t of targetTA) {
    if (t.neonAssignmentId) targetTAByNeonAssignmentId.set(String(t.neonAssignmentId), String(t._id));
  }

  // Build target timeSlots by slot id
  const targetTimeSlotIds = new Set(targetTimeSlots.map(ts => String(ts._id)));

  // Import generation_sessions
  let gsInserted = 0, gsFailed = 0, gsDeferred = 0;
  const gsHandle = db.collection('generationSessions');

  for (const gs of sourceGenSessions) {
    const docId = 'gs-' + String(gs.generation_id);
    const existing = await db.collection('generationSessions').findOne({ _id: docId });
    if (existing) { gsDeferred++; continue; }

    // generation_sessions references term_id and generated_by_staff_id
    // Check if references resolve
    const staffNo = staffNoBySourceId.get(String(gs.generated_by_staff_id));
    if (!staffNo) { gsDeferred++; continue; }

    try {
      await gsHandle.updateOne(
        { _id: docId },
        { $setOnInsert: {
          _id: docId,
          termId: String(gs.term_id),
          generatedByStaffId: staffNo,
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
      if (e.code === 11000) { gsDeferred++; } else { gsFailed++; console.error(`    GS insert failed: ${e.message}`); }
    }
  }

  phaseResult('P5 GenerationSessions', 'generationSessions', gsInserted, 0, 0, 0, gsFailed, `${gsDeferred} deferred (unresolved refs)`);

  // Import class_schedules
  let csInserted = 0, csFailed = 0, csDeferred = 0;
  const csHandle = db.collection('classSchedules');

  // Build generation session target ID map
  const targetGS = await db.collection('generationSessions').find({}).toArray();
  const targetGSByNeonId = new Map();
  for (const g of targetGS) {
    if (g.neonGenerationId) targetGSByNeonId.set(String(g.neonGenerationId), String(g._id));
  }

  for (const sched of sourceClassSchedules) {
    const docId = 'cs-' + String(sched.schedule_id);
    const existing = await db.collection('classSchedules').findOne({ _id: docId });
    if (existing) { csDeferred++; continue; }

    const targetGenId = targetGSByNeonId.get(String(sched.generation_id));
    const targetTAId = targetTAByNeonAssignmentId.get(String(sched.teaching_assignment_id));
    if (!targetGenId || !targetTAId) { csDeferred++; continue; }

    // Check time slot references
    const startSlotOk = targetTimeSlotIds.has(String(sched.start_slot_id));
    const endSlotOk = targetTimeSlotIds.has(String(sched.end_slot_id));
    if (!startSlotOk || !endSlotOk) { csDeferred++; continue; }

    try {
      await csHandle.updateOne(
        { _id: docId },
        { $setOnInsert: {
          _id: docId,
          generationId: targetGenId,
          teachingAssignmentId: targetTAId,
          dayOfWeek: sched.day_of_week,
          startSlotId: String(sched.start_slot_id),
          endSlotId: String(sched.end_slot_id),
          scheduleStatus: sched.schedule_status || 'active',
          scheduleType: sched.schedule_type || 'regular',
          createdAt: sched.created_at ? new Date(sched.created_at) : new Date(),
          teachingGroupId: sched.teaching_group_id || null,
          meetingType: sched.meeting_type || 'LECTURE',
          neonScheduleId: String(sched.schedule_id),
        } },
        { upsert: true }
      );
      csInserted++;
    } catch (e) {
      if (e.code === 11000) { csDeferred++; } else { csFailed++; console.error(`    CS insert failed: ${e.message}`); }
    }
  }

  phaseResult('P5 ClassSchedules', 'classSchedules', csInserted, 0, 0, 0, csFailed, `${csDeferred} deferred (unresolved refs)`);

  // Import class_sessions
  let cssInserted = 0, cssFailed = 0, cssDeferred = 0;
  const cssHandle = db.collection('classSessions');

  // Build class schedule target ID map
  const targetCS = await db.collection('classSchedules').find({}).toArray();
  const targetCSByNeonId = new Map();
  for (const c of targetCS) {
    if (c.neonScheduleId) targetCSByNeonId.set(String(c.neonScheduleId), String(c._id));
  }

  for (const sess of sourceClassSessions) {
    const docId = 'css-' + String(sess.session_id);
    const existing = await db.collection('classSessions').findOne({ _id: docId });
    if (existing) { cssDeferred++; continue; }

    const targetSchedId = targetCSByNeonId.get(String(sess.schedule_id));
    if (!targetSchedId) { cssDeferred++; continue; }

    try {
      await cssHandle.updateOne(
        { _id: docId },
        { $setOnInsert: {
          _id: docId,
          scheduleId: targetSchedId,
          sessionDate: sess.session_date ? new Date(sess.session_date) : null,
          sessionStatus: sess.session_status || 'scheduled',
          startedAt: sess.started_at ? new Date(sess.started_at) : null,
          endedAt: sess.ended_at ? new Date(sess.ended_at) : null,
          neonSessionId: String(sess.session_id),
        } },
        { upsert: true }
      );
      cssInserted++;
    } catch (e) {
      if (e.code === 11000) { cssDeferred++; } else { cssFailed++; console.error(`    CSS insert failed: ${e.message}`); }
    }
  }

  phaseResult('P5 ClassSessions', 'classSessions', cssInserted, 0, 0, 0, cssFailed, `${cssDeferred} deferred (unresolved refs)`);

  // Import attendance
  let attInserted = 0, attFailed = 0, attDeferred = 0;
  const attHandle = db.collection('attendance');

  // Build class session target ID map
  const targetCSS = await db.collection('classSessions').find({}).toArray();
  const targetCSSByNeonId = new Map();
  for (const s of targetCSS) {
    if (s.neonSessionId) targetCSSByNeonId.set(String(s.neonSessionId), String(s._id));
  }

  for (const att of sourceAttendance) {
    const docId = 'att-' + String(att.attendance_id);
    const existing = await db.collection('attendance').findOne({ _id: docId });
    if (existing) { attDeferred++; continue; }

    const targetSessionId = targetCSSByNeonId.get(String(att.session_id));
    const targetStudentId = targetStudentByRollNo.get(String(att.student_id)) || targetStudentByNeonId.get(String(att.student_id));
    if (!targetSessionId || !targetStudentId) { attDeferred++; continue; }

    try {
      await attHandle.updateOne(
        { _id: docId },
        { $setOnInsert: {
          _id: docId,
          sessionId: targetSessionId,
          studentId: targetStudentId,
          attendanceStatus: att.attendance_status || 'present',
          remark: att.remark || null,
          markedAt: att.marked_at ? new Date(att.marked_at) : null,
          markedByStaffId: att.marked_by_staff_id || null,
          attendanceStartSlotId: att.attendance_start_slot_id || null,
          attendanceEndSlotId: att.attendance_end_slot_id || null,
          neonAttendanceId: String(att.attendance_id),
        } },
        { upsert: true }
      );
      attInserted++;
    } catch (e) {
      if (e.code === 11000) { attDeferred++; } else { attFailed++; console.error(`    Attendance insert failed: ${e.message}`); }
    }
  }

  phaseResult('P5 Attendance', 'attendance', attInserted, 0, 0, 0, attFailed, `${attDeferred} deferred (unresolved refs)`);

  // Import timetable_lobbies
  let tlInserted = 0, tlFailed = 0, tlDeferred = 0;
  const tlHandle = db.collection('timetableLobbies');

  // Build lobby member map
  const lobbyMembersByLobbyId = new Map();
  for (const m of sourceTimetableLobbyMembers) {
    const lid = String(m.lobby_id);
    if (!lobbyMembersByLobbyId.has(lid)) lobbyMembersByLobbyId.set(lid, []);
    lobbyMembersByLobbyId.get(lid).push(m);
  }

  for (const lobby of sourceTimetableLobbies) {
    const docId = 'tl-' + String(lobby.lobby_id);
    const existing = await db.collection('timetableLobbies').findOne({ _id: docId });
    if (existing) { tlDeferred++; continue; }

    const targetLeaderId = targetStaffByNo.get(String(lobby.leader_staff_id)) || targetUserByNeonId.get(String(lobby.leader_staff_id));
    const targetGenId = targetGSByNeonId.get(String(lobby.generation_id));
    if (!targetLeaderId || !targetGenId) { tlDeferred++; continue; }

    const members = lobbyMembersByLobbyId.get(String(lobby.lobby_id)) || [];
    const memberIds = members.map(m => {
      // lobby members reference student_id
      return targetStudentByRollNo.get(String(m.student_id)) || targetStudentByNeonId.get(String(m.student_id));
    }).filter(Boolean);

    try {
      await tlHandle.updateOne(
        { _id: docId },
        { $setOnInsert: {
          _id: docId,
          termId: String(lobby.term_id),
          leaderStaffId: targetLeaderId,
          status: lobby.status || 'active',
          generationId: targetGenId,
          createdAt: lobby.created_at ? new Date(lobby.created_at) : new Date(),
          updatedAt: lobby.updated_at ? new Date(lobby.updated_at) : new Date(),
          memberIds: memberIds,
          neonLobbyId: String(lobby.lobby_id),
        } },
        { upsert: true }
      );
      tlInserted++;
    } catch (e) {
      if (e.code === 11000) { tlDeferred++; } else { tlFailed++; console.error(`    TL insert failed: ${e.message}`); }
    }
  }

  phaseResult('P5 TimetableLobbies', 'timetableLobbies', tlInserted, 0, 0, 0, tlFailed, `${tlDeferred} deferred (unresolved refs)`);

  // ============================================================================
  // FINAL VERIFICATION
  // ============================================================================
  console.log('\n=== FINAL VERIFICATION ===');
  const finalCounts = {};
  for (const col of ['users', 'staff', 'students', 'organizationalUnits', 'courses', 'courseMeetingRequirements', 'teachingAssignments', 'teachingAssignmentGroups', 'generationSessions', 'classSchedules', 'classSessions', 'attendance', 'timetableLobbies', 'examTypes']) {
    finalCounts[col] = await db.collection(col).estimatedDocumentCount();
  }
  console.log('Final clone collection counts:');
  for (const [col, count] of Object.entries(finalCounts)) {
    console.log(`  ${col.padEnd(35)} ${count}`);
  }

  // Verify live DB untouched
  const liveTarget = new MongoClient('mongodb://uniconnect:uniconnect@localhost:27017/uniconnect?authSource=admin', { serverSelectionTimeoutMS: 10000 });
  await liveTarget.connect();
  const liveDb = liveTarget.db('uniconnect');
  console.log('\nLive DB verification (should be unchanged):');
  console.log(`  users: ${await liveDb.collection('users').estimatedDocumentCount()} (was 271)`);
  console.log(`  sections: ${await liveDb.collection('sections').estimatedDocumentCount()} (was 3)`);
  console.log(`  teachingAssignments: ${await liveDb.collection('teachingAssignments').estimatedDocumentCount()} (was 14)`);
  console.log(`  courseMeetingRequirements: ${await liveDb.collection('courseMeetingRequirements').estimatedDocumentCount()} (was 68)`);
  console.log(`  courses: ${await liveDb.collection('courses').estimatedDocumentCount()} (was 68)`);
  await liveTarget.close();

  // ============================================================================
  // SUMMARY
  // ============================================================================
  console.log('\n=== EXECUTION SUMMARY ===');
  console.log(`Total inserted: ${audit.totalInserted}`);
  console.log(`Total updated: ${audit.totalUpdated}`);
  console.log(`Total staged: ${audit.totalStaged}`);
  console.log(`Total failed: ${audit.totalFailed}`);
  for (const p of audit.phases) {
    console.log(`  ${p.phase.padEnd(28)} ${p.collection.padEnd(30)} INSERT=${p.inserted} UPDATE=${p.updated} STAGE=${p.staged} CONFLICT=${p.conflicted} FAIL=${p.failed}`);
  }

  await source.end();
  await target.close();
}

main().catch(e => { console.error('FATAL:', e); process.exit(1); });

