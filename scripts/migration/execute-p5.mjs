// ============================================================================
// P5 TIMETABLE PHASE 2 EXECUTION -- import remaining timetable records
// Builds reference maps from already-inserted data + source crosswalks, then
// imports resolvable records. Idempotent: uses $setOnInsert with upsert.
// ============================================================================

import pg from 'pg';
import { MongoClient } from 'mongodb';

const { Client } = pg;
const SOURCE_URI = process.env.NEON_DATABASE_URL;
const TARGET_URI = process.env.MONGODB_URI;
const TARGET_DB = process.env.MONGODB_DB || 'uniconnect_clone';

const audit = { phases: [], totalInserted: 0, totalFailed: 0, totalDeferred: 0 };

function phaseResult(name, collection, inserted, deferred, failed, detail = '') {
  const r = { phase: name, collection, inserted, deferred, failed, detail };
  audit.phases.push(r);
  audit.totalInserted += inserted;
  audit.totalDeferred += deferred;
  audit.totalFailed += failed;
  console.log(`  ${name.padEnd(28)} ${collection.padEnd(30)} INSERT=${inserted} DEFER=${deferred} FAIL=${failed} ${detail}`);
}

async function main() {
  const source = new Client({ connectionString: SOURCE_URI });
  const target = new MongoClient(TARGET_URI, { serverSelectionTimeoutMS: 10000 });
  await source.connect();
  await target.connect();
  const db = target.db(TARGET_DB);

  function q(sql) { return source.query(sql).then(r => r.rows); }

  console.log('=== P5 TIMETABLE PHASE 2 ===');

  const [
    sourceClassSchedules, sourceClassSessions, sourceAttendance,
    sourceTimetableLobbies, sourceTimetableLobbyMembers,
    sourceTimeSlots, sourceStaff, sourceStudents,
  ] = await Promise.all([
    q('SELECT * FROM class_schedules ORDER BY schedule_id'),
    q('SELECT * FROM class_sessions ORDER BY session_id'),
    q('SELECT * FROM attendance ORDER BY attendance_id'),
    q('SELECT * FROM timetable_lobbies ORDER BY lobby_id'),
    q('SELECT * FROM timetable_lobby_members ORDER BY lobby_id'),
    q('SELECT * FROM time_slots ORDER BY slot_id'),
    q('SELECT staff_id, staff_no FROM staff'),
    q('SELECT student_id, roll_no FROM students'),
  ]);

  // Load current target state
  const targetGS = await db.collection('generationSessions').find({}).toArray();
  const targetTA = await db.collection('teachingAssignments').find({}).toArray();
  const targetTimeSlots = await db.collection('timeSlots').find({}).toArray();
  const targetStaff = await db.collection('staff').find({}).toArray();
  const targetStudents = await db.collection('students').find({}).toArray();
  const targetCS = await db.collection('classSchedules').find({}).toArray();

  // Build reference maps
  const targetGSByNeonId = new Map();
  for (const g of targetGS) if (g.neonGenerationId) targetGSByNeonId.set(String(g.neonGenerationId), String(g._id));

  const targetTAByNeonId = new Map();
  for (const t of targetTA) if (t.neonAssignmentId) targetTAByNeonId.set(String(t.neonAssignmentId), String(t._id));

  const targetTimeSlotIds = new Set(targetTimeSlots.map(ts => String(ts._id)));

  const targetStaffByNo = new Map();
  for (const s of targetStaff) targetStaffByNo.set(String(s.staffNo), String(s._id));

  const targetStudentByRollNo = new Map();
  for (const s of targetStudents) targetStudentByRollNo.set(String(s.rollNo), String(s._id));

  const targetCSIds = new Set(targetCS.map(c => String(c._id)));
  const targetCSByNeonId = new Map();
  for (const c of targetCS) if (c.neonScheduleId) targetCSByNeonId.set(String(c.neonScheduleId), String(c._id));

  // ============================================================================
  // BUILD CROSSWALKS (source UUID -> target _id)
  // ============================================================================

  // time_slots: UUID slot_id -> target 'slot-{period_no}'
  const slotUuidToTargetId = new Map();
  for (const ts of sourceTimeSlots) {
    slotUuidToTargetId.set(String(ts.slot_id), 'slot-' + ts.period_no);
  }

  // staff: UUID staff_id -> target 'staff-{staffNo}'
  const staffUuidToTargetId = new Map();
  for (const s of sourceStaff) {
    const targetId = targetStaffByNo.get(String(s.staff_no));
    if (targetId) staffUuidToTargetId.set(String(s.staff_id), targetId);
  }

  // students: UUID student_id -> target _id (via roll_no)
  const studentUuidToTargetId = new Map();
  for (const s of sourceStudents) {
    const targetId = targetStudentByRollNo.get(String(s.roll_no));
    if (targetId) studentUuidToTargetId.set(String(s.student_id), targetId);
  }

  console.log(`Crosswalks: slots=${slotUuidToTargetId.size}, staff=${staffUuidToTargetId.size}, students=${studentUuidToTargetId.size}`);

  // ============================================================================
  // Import ClassSchedules
  // ============================================================================
  console.log('\n--- ClassSchedules ---');
  let csInserted = 0, csDeferred = 0, csFailed = 0;
  const csHandle = db.collection('classSchedules');

  for (const sched of sourceClassSchedules) {
    const docId = 'cs-' + String(sched.schedule_id);
    if (targetCSIds.has(docId)) { csDeferred++; continue; }

    const targetGenId = targetGSByNeonId.get(String(sched.generation_id));
    const targetTAId = sched.teaching_assignment_id ? targetTAByNeonId.get(String(sched.teaching_assignment_id)) : null;
    const targetStartSlotId = slotUuidToTargetId.get(String(sched.start_slot_id));
    const targetEndSlotId = slotUuidToTargetId.get(String(sched.end_slot_id));

    if (!targetGenId || !targetStartSlotId || !targetEndSlotId) {
      csDeferred++; continue;
    }

    if (!targetTimeSlotIds.has(targetStartSlotId) || !targetTimeSlotIds.has(targetEndSlotId)) {
      csDeferred++; continue;
    }

    try {
      await csHandle.updateOne(
        { _id: docId },
        { $setOnInsert: {
          _id: docId,
          generationId: targetGenId,
          teachingAssignmentId: targetTAId,
          dayOfWeek: sched.day_of_week,
          startSlotId: targetStartSlotId,
          endSlotId: targetEndSlotId,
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
      targetCSIds.add(docId);
      targetCSByNeonId.set(String(sched.schedule_id), docId);
    } catch (e) {
      if (e.code === 11000) { csDeferred++; } else { csFailed++; console.error('    CS failed: ' + e.message); }
    }
  }
  phaseResult('P5 ClassSchedules', 'classSchedules', csInserted, csDeferred, csFailed);

  // ============================================================================
  // Import ClassSessions
  // ============================================================================
  console.log('\n--- ClassSessions ---');
  const targetCSS = await db.collection('classSessions').find({}).toArray();
  const targetCSSIds = new Set(targetCSS.map(s => String(s._id)));

  let cssInserted = 0, cssDeferred = 0, cssFailed = 0;
  const cssHandle = db.collection('classSessions');

  for (const sess of sourceClassSessions) {
    const docId = 'css-' + String(sess.session_id);
    if (targetCSSIds.has(docId)) { cssDeferred++; continue; }

    const targetSchedId = targetCSByNeonId.get(String(sess.schedule_id));
    if (!targetSchedId) { cssDeferred++; continue; }

    try {
      await cssHandle.updateOne(
        { _id: docId },
        { $setOnInsert: {
          _id: docId,
          scheduleId: targetSchedId,
          sessionDate: sess.session_date ? new Date(sess.session_date).toISOString() : null,
          sessionStatus: sess.session_status || 'scheduled',
          startedAt: sess.started_at ? new Date(sess.started_at) : null,
          endedAt: sess.ended_at ? new Date(sess.ended_at) : null,
          neonSessionId: String(sess.session_id),
        } },
        { upsert: true }
      );
      cssInserted++;
      targetCSSIds.add(docId);
    } catch (e) {
      if (e.code === 11000) { cssDeferred++; } else { cssFailed++; console.error('    CSS failed: ' + e.message); }
    }
  }
  phaseResult('P5 ClassSessions', 'classSessions', cssInserted, cssDeferred, cssFailed);

  // Reload class sessions for Attendance
  const targetCSS2 = await db.collection('classSessions').find({}).toArray();
  const targetCSSByNeonId = new Map();
  for (const s of targetCSS2) if (s.neonSessionId) targetCSSByNeonId.set(String(s.neonSessionId), String(s._id));

  // ============================================================================
  // Import Attendance
  // ============================================================================
  console.log('\n--- Attendance ---');
  const targetAtt = await db.collection('attendance').find({}).toArray();
  const targetAttIds = new Set(targetAtt.map(a => String(a._id)));

  let attInserted = 0, attDeferred = 0, attFailed = 0;
  const attHandle = db.collection('attendance');

  for (const att of sourceAttendance) {
    const docId = 'att-' + String(att.attendance_id);
    if (targetAttIds.has(docId)) { attDeferred++; continue; }

    const targetSessionId = targetCSSByNeonId.get(String(att.session_id));
    const targetStudentId = studentUuidToTargetId.get(String(att.student_id));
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
          markedByStaffId: att.marked_by_staff_id ? staffUuidToTargetId.get(String(att.marked_by_staff_id)) || null : null,
          attendanceStartSlotId: att.attendance_start_slot_id ? slotUuidToTargetId.get(String(att.attendance_start_slot_id)) || null : null,
          attendanceEndSlotId: att.attendance_end_slot_id ? slotUuidToTargetId.get(String(att.attendance_end_slot_id)) || null : null,
          neonAttendanceId: String(att.attendance_id),
        } },
        { upsert: true }
      );
      attInserted++;
      targetAttIds.add(docId);
    } catch (e) {
      if (e.code === 11000) { attDeferred++; } else { attFailed++; console.error('    Att failed: ' + e.message); }
    }
  }
  phaseResult('P5 Attendance', 'attendance', attInserted, attDeferred, attFailed);

  // ============================================================================
  // Import TimetableLobbies
  // ============================================================================
  console.log('\n--- TimetableLobbies ---');
  const targetTL = await db.collection('timetableLobbies').find({}).toArray();
  const targetTLIds = new Set(targetTL.map(t => String(t._id)));

  const lobbyMembersByLobbyId = new Map();
  for (const m of sourceTimetableLobbyMembers) {
    const lid = String(m.lobby_id);
    if (!lobbyMembersByLobbyId.has(lid)) lobbyMembersByLobbyId.set(lid, []);
    lobbyMembersByLobbyId.get(lid).push(m);
  }

  let tlInserted = 0, tlDeferred = 0, tlFailed = 0;
  const tlHandle = db.collection('timetableLobbies');

  for (const lobby of sourceTimetableLobbies) {
    const docId = 'tl-' + String(lobby.lobby_id);
    if (targetTLIds.has(docId)) { tlDeferred++; continue; }

    const targetLeaderId = staffUuidToTargetId.get(String(lobby.leader_staff_id));
    const targetGenId = lobby.generation_id ? targetGSByNeonId.get(String(lobby.generation_id)) : null;
    if (!targetLeaderId) { tlDeferred++; continue; }

    const members = lobbyMembersByLobbyId.get(String(lobby.lobby_id)) || [];
    const memberIds = members.map(m =>
      staffUuidToTargetId.get(String(m.staff_id))
    ).filter(Boolean);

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
      targetTLIds.add(docId);
    } catch (e) {
      if (e.code === 11000) { tlDeferred++; } else { tlFailed++; console.error('    TL failed: ' + e.message); }
    }
  }
  phaseResult('P5 TimetableLobbies', 'timetableLobbies', tlInserted, tlDeferred, tlFailed);

  // ============================================================================
  // FINAL VERIFICATION
  // ============================================================================
  console.log('\n=== FINAL COUNTS ===');
  for (const col of ['users', 'staff', 'students', 'organizationalUnits', 'courses', 'courseMeetingRequirements', 'teachingAssignments', 'teachingAssignmentGroups', 'generationSessions', 'classSchedules', 'classSessions', 'attendance', 'timetableLobbies', 'examTypes']) {
    const count = await db.collection(col).estimatedDocumentCount();
    console.log('  ' + col.padEnd(35) + count);
  }

  console.log('\n=== SUMMARY ===');
  console.log('Total inserted: ' + audit.totalInserted);
  console.log('Total deferred: ' + audit.totalDeferred);
  console.log('Total failed: ' + audit.totalFailed);
  for (const p of audit.phases) {
    console.log('  ' + p.phase.padEnd(28) + p.collection.padEnd(30) + 'INSERT=' + p.inserted + ' DEFER=' + p.deferred + ' FAIL=' + p.failed);
  }

  await source.end();
  await target.close();
}

main().catch(e => { console.error('FATAL:', e); process.exit(1); });
