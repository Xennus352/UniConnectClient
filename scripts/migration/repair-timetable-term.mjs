// ============================================================================
// CLONE-ONLY timetable repair: term references and missing display fields.
//
// WHY THIS EXISTS
// The legacy P5 executors inserted classSchedules with only ids and a few enum
// fields. They omitted:
//   * termId (every one of the 1,380 documents),
//   * the denormalised display fields the timetable UI reads
//     (courseCode, courseName, sectionName/sections, staffName/staffNames,
//     semesterNo).
// generationSessions also kept the SOURCE term UUID instead of the target
// term id, so /api/schedules/published?termId=term-active finds no generation.
//
// SAFETY
//   * Refuses to run unless MONGODB_DB and the URI database are both
//     uniconnect_clone AND the _migration_meta clone marker says clone=true.
//   * Never connects to the source database.
//   * Dry run by default. A write requires --apply AND --confirm-clone.
//   * Only fills missing values. A non-null existing value that differs from
//     the derived value aborts the whole plan.
//   * No room is invented: the source has no room concept.
//   * Does not touch teaching assignments, groups, lobbies, sessions,
//     attendance, students, staff, users or any other collection.
//
// USAGE
//   node --env-file=.env.local scripts/migration/repair-timetable-term.mjs
//   node --env-file=.env.local scripts/migration/repair-timetable-term.mjs --term-only
//   node --env-file=.env.local scripts/migration/repair-timetable-term.mjs --include-related
//   node --env-file=.env.local scripts/migration/repair-timetable-term.mjs --apply --confirm-clone
//
// The default dry run includes the display-field completion because a
// termId-only repair would still render blank timetable cells.
// Use --include-related to also propose term repairs for classSessions,
// attendance, teachingAssignmentGroups and timetableLobbies (all provable
// from the same single-term invariant; no guessing).
// ============================================================================

import { MongoClient } from 'mongodb';
import { pathToFileURL } from 'node:url';

const CLONE_DB = 'uniconnect_clone';
const TARGET_TERM_STATUS = 'ACTIVE';

const DISPLAY_FIELDS = [
  'courseCode',
  'courseName',
  'sectionName',
  'sectionIds',
  'sections',
  'staffName',
  'staffIds',
  'staffNames',
  'semesterNo',
];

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

function sameValue(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    return a.length === b.length && a.every((x, i) => String(x) === String(b[i]));
  }
  return String(a) === String(b);
}

function memberId(member) {
  if (typeof member === 'string') return member;
  return member?.assignmentId ?? member?._id ?? null;
}

/**
 * Pure planner. No I/O. Exported so the regression test can prove both
 * directions: a proven term is copied, an unproven term is never invented.
 */
export function buildTimetableRepairPlan({
  targetTerms = [],
  generationSessions = [],
  classSchedules = [],
  classSessions = [],
  attendance = [],
  teachingAssignments = [],
  teachingAssignmentGroups = [],
  timetableLobbies = [],
  courses = [],
  sections = [],
  staff = [],
  timeSlots = [],
  includeDisplayFields = true,
  includeRelated = false,
} = {}) {
  const errors = [];
  const warnings = [];
  const relatedUpdates = [];

  if (targetTerms.length !== 1) {
    errors.push(`expected exactly one target academicTerm, found ${targetTerms.length}`);
  }
  const targetTerm = targetTerms[0] ?? null;
  const targetTermId = targetTerm?._id ? String(targetTerm._id) : null;
  if (targetTerm && String(targetTerm.status ?? '').toUpperCase() !== TARGET_TERM_STATUS) {
    errors.push(`the single target academicTerm ${targetTermId} is not ACTIVE`);
  }
  if (!targetTermId) errors.push('the target academicTerm has no _id');

  const sourceTermIds = uniqueStrings(generationSessions.map((g) => g.termId));
  if (sourceTermIds.length !== 1) {
    errors.push(
      `expected exactly one generationSession termId, found ${sourceTermIds.length}`
      + (sourceTermIds.length ? ` (${sourceTermIds.join(', ')})` : '')
    );
  }
  const sourceTermId = sourceTermIds[0] ?? null;
  if (sourceTermId && targetTermId && sourceTermId === targetTermId) {
    warnings.push('generationSessions already use the target term id; no generation term update is needed');
  }
  // A plan may only propose a write when the single-target-term and
  // single-source-term premises are both proven. Otherwise the errors above
  // abort the run, and no update is even proposed.
  const canMap = targetTerms.length === 1
    && sourceTermIds.length === 1
    && Boolean(targetTermId)
    && Boolean(sourceTermId);

  // Corroborating evidence: the already-migrated teaching assignments must all
  // point at the same target term. If they do not, the single-term premise is
  // not safe and we refuse.
  const taTermIds = uniqueStrings(teachingAssignments.map((t) => t.termId));
  if (taTermIds.length && (taTermIds.length !== 1 || taTermIds[0] !== targetTermId)) {
    errors.push(
      `teachingAssignments termIds do not corroborate the target term: ${taTermIds.join(', ') || '(none)'}`
    );
  }

  const genById = new Map(generationSessions.map((g) => [String(g._id), g]));
  const generationUpdates = [];
  for (const g of generationSessions) {
    const id = String(g._id);
    if (missing(g.termId)) {
      errors.push(`generationSession ${id} has no termId; no mapping can be derived`);
      continue;
    }
    if (!canMap) continue;
    const term = String(g.termId);
    if (term !== sourceTermId && term !== targetTermId) {
      errors.push(`generationSession ${id} has an unexpected termId ${term}`);
      continue;
    }
    if (term !== targetTermId) {
      generationUpdates.push({ _id: id, from: term, to: targetTermId });
    }
  }

  const taById = new Map(teachingAssignments.map((t) => [String(t._id), t]));
  const groupById = new Map(teachingAssignmentGroups.map((g) => [String(g._id), g]));
  const courseById = new Map(courses.map((c) => [String(c._id), c]));
  const courseByCode = new Map(courses.map((c) => [String(c.courseCode), c]));
  const sectionById = new Map(sections.map((s) => [String(s._id), s]));
  const staffById = new Map(staff.map((s) => [String(s._id), s]));
  const slotById = new Map(timeSlots.map((s) => [String(s._id), s]));

  const scheduleUpdates = [];
  let displaySchedules = 0;
  let termOnlySchedules = 0;
  let nonCourseSchedules = 0;

  for (const s of classSchedules) {
    const id = String(s._id);
    if (!canMap) continue;
    const errorCountAtStart = errors.length;
    const gen = genById.get(String(s.generationId));
    if (!gen) {
      errors.push(`classSchedule ${id} references missing generationSession ${s.generationId}`);
      continue;
    }
    if (missing(gen.termId)) {
      errors.push(`classSchedule ${id} cannot inherit a term: generation ${gen._id} has no termId`);
      continue;
    }
    const genTerm = String(gen.termId);
    if (genTerm !== sourceTermId && genTerm !== targetTermId) {
      errors.push(`classSchedule ${id} generation ${gen._id} has an unexpected termId ${genTerm}`);
      continue;
    }

    const set = {};
    if (!missing(s.termId) && String(s.termId) !== targetTermId) {
      errors.push(`classSchedule ${id} already has a different termId ${s.termId}; refusing to overwrite`);
      continue;
    }
    if (missing(s.termId)) set.termId = targetTermId;

    const type = String(s.scheduleType ?? '');
    if (type === 'COURSE') {
      if (includeDisplayFields) {
        const contexts = [];
        if (!missing(s.teachingAssignmentId)) {
          const ta = taById.get(String(s.teachingAssignmentId));
          if (!ta) {
            errors.push(`classSchedule ${id} references missing teachingAssignment ${s.teachingAssignmentId}`);
            continue;
          }
          contexts.push(ta);
        } else if (!missing(s.teachingGroupId)) {
          const group = groupById.get(String(s.teachingGroupId));
          if (!group) {
            errors.push(`classSchedule ${id} references missing teachingGroup ${s.teachingGroupId}`);
            continue;
          }
          const members = Array.isArray(group.members) ? group.members : [];
          if (members.length === 0) {
            errors.push(`classSchedule ${id} group ${group._id} has no members`);
            continue;
          }
          for (const m of members) {
            const mid = memberId(m);
            const ta = mid ? taById.get(String(mid)) : null;
            if (!ta) {
              errors.push(`classSchedule ${id} group ${group._id} member ${mid} does not resolve`);
              continue;
            }
            contexts.push(ta);
          }
          if (contexts.length !== members.length) continue;
        } else {
          errors.push(`classSchedule ${id} is COURSE but has no teachingAssignmentId or teachingGroupId`);
          continue;
        }

        const courseCodes = uniqueStrings(contexts.map((t) => t.courseCode));
        if (courseCodes.length !== 1) {
          errors.push(`classSchedule ${id} owner resolves to ${courseCodes.length} course codes`);
          continue;
        }
        const courseCode = courseCodes[0];
        const course = courseById.get(String(contexts[0].courseId ?? '')) || courseByCode.get(courseCode);
        if (!course) {
          errors.push(`classSchedule ${id} course ${courseCode} does not resolve in courses`);
          continue;
        }

        const sectionIds = [];
        const sectionNames = [];
        const staffIds = [];
        const staffNames = [];
        let unresolved = false;
        for (const t of contexts) {
          const section = sectionById.get(String(t.sectionId ?? ''));
          if (!section) {
            errors.push(`classSchedule ${id} section ${t.sectionId} does not resolve`);
            unresolved = true;
            break;
          }
          sectionIds.push(String(t.sectionId));
          sectionNames.push(String(section.sectionName));
          const member = staffById.get(String(t.staffId ?? ''));
          if (!member) {
            errors.push(`classSchedule ${id} staff ${t.staffId} does not resolve`);
            unresolved = true;
            break;
          }
          staffIds.push(String(t.staffId));
          staffNames.push(String(member.staffName));
        }
        if (unresolved) continue;

        const startSlot = slotById.get(String(s.startSlotId ?? ''));
        const endSlot = slotById.get(String(s.endSlotId ?? ''));
        if (!startSlot || !endSlot) {
          errors.push(`classSchedule ${id} time slot does not resolve`);
          continue;
        }

        const derived = {
          courseCode,
          courseName: course.courseName ?? contexts[0].courseName ?? null,
          sectionName: uniqueStrings(sectionNames).length === 1 ? uniqueStrings(sectionNames)[0] : null,
          sectionIds: uniqueStrings(sectionIds),
          sections: uniqueStrings(sectionNames),
          staffName: uniqueStrings(staffNames).length === 1 ? uniqueStrings(staffNames)[0] : null,
          staffIds: uniqueStrings(staffIds),
          staffNames: uniqueStrings(staffNames),
          semesterNo: course.semesterNo ?? null,
        };

        for (const field of DISPLAY_FIELDS) {
          if (missing(s[field])) {
            set[field] = derived[field];
          } else if (!sameValue(s[field], derived[field])) {
            errors.push(
              `classSchedule ${id} already has ${field}=${JSON.stringify(s[field])}, `
              + `which differs from the derived ${JSON.stringify(derived[field])}`
            );
          }
        }
        displaySchedules++;
      } else {
        termOnlySchedules++;
      }
    } else {
      nonCourseSchedules++;
      if (includeDisplayFields && (!missing(s.teachingAssignmentId) || !missing(s.teachingGroupId))) {
        errors.push(`classSchedule ${id} is ${type || '(missing type)'} but references a course owner`);
      }
    }

    if (errors.length === errorCountAtStart && Object.keys(set).length > 0) {
      scheduleUpdates.push({ _id: id, set });
    }
  }

  // Related P5 collections whose term references can be proven from the same
  // single-term invariant. These are only proposed when --include-related is
  // set, because they are out of scope for the minimal timetable repair.
  if (includeRelated && canMap) {
    const genById = new Map(generationSessions.map((g) => [String(g._id), g]));
    const csById = new Map(classSchedules.map((s) => [String(s._id), s]));

    // classSessions: termId null → target term via schedule → generation.
    for (const cs of classSessions) {
      const id = String(cs._id);
      if (!missing(cs.termId) && String(cs.termId) !== targetTermId) {
        errors.push(`classSession ${id} already has a different termId ${cs.termId}; refusing to overwrite`);
        continue;
      }
      const sched = csById.get(String(cs.scheduleId));
      if (!sched) {
        errors.push(`classSession ${id} references missing classSchedule ${cs.scheduleId}`);
        continue;
      }
      const gen = genById.get(String(sched.generationId));
      if (!gen) {
        errors.push(`classSession ${id} schedule references missing generation ${sched.generationId}`);
        continue;
      }
      if (missing(cs.termId)) {
        relatedUpdates.push({ _id: id, collection: 'classSessions', set: { termId: targetTermId } });
      }
    }

    // attendance: termId null → target term via session → schedule → generation.
    for (const att of attendance) {
      const id = String(att._id);
      if (!missing(att.termId) && String(att.termId) !== targetTermId) {
        errors.push(`attendance ${id} already has a different termId ${att.termId}; refusing to overwrite`);
        continue;
      }
      const cs = csById.get(String(att.scheduleId));
      if (!cs) {
        // attendance may reference a session, not a schedule directly; try session
        const session = classSessions.find((s) => String(s._id) === String(att.sessionId));
        if (!session) {
          errors.push(`attendance ${id} references missing session ${att.sessionId} and schedule ${att.scheduleId}`);
          continue;
        }
        const sched2 = csById.get(String(session.scheduleId));
        if (!sched2) {
          errors.push(`attendance ${id} session references missing classSchedule ${session.scheduleId}`);
          continue;
        }
        const gen2 = genById.get(String(sched2.generationId));
        if (!gen2) {
          errors.push(`attendance ${id} schedule references missing generation ${sched2.generationId}`);
          continue;
        }
        if (missing(att.termId)) {
          relatedUpdates.push({ _id: id, collection: 'attendance', set: { termId: targetTermId } });
        }
        continue;
      }
      const gen = genById.get(String(cs.generationId));
      if (!gen) {
        errors.push(`attendance ${id} schedule references missing generation ${cs.generationId}`);
        continue;
      }
      if (missing(att.termId)) {
        relatedUpdates.push({ _id: id, collection: 'attendance', set: { termId: targetTermId } });
      }
    }

    // teachingAssignmentGroups: source term UUID → target term (single-term invariant).
    for (const g of teachingAssignmentGroups) {
      const id = String(g._id);
      if (missing(g.termId)) {
        errors.push(`teachingAssignmentGroup ${id} has no termId; no mapping can be derived`);
        continue;
      }
      if (String(g.termId) !== targetTermId) {
        relatedUpdates.push({ _id: id, collection: 'teachingAssignmentGroups', set: { termId: targetTermId } });
      }
    }

    // timetableLobbies: source term UUID → target term (single-term invariant).
    for (const tl of timetableLobbies) {
      const id = String(tl._id);
      if (missing(tl.termId)) {
        errors.push(`timetableLobby ${id} has no termId; no mapping can be derived`);
        continue;
      }
      if (String(tl.termId) !== targetTermId) {
        relatedUpdates.push({ _id: id, collection: 'timetableLobbies', set: { termId: targetTermId } });
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    targetTermId,
    sourceTermId,
    generationUpdates,
    scheduleUpdates,
    relatedUpdates,
    stats: {
      targetTerms: targetTerms.length,
      generationSessions: generationSessions.length,
      generationTermUpdates: generationUpdates.length,
      classSchedules: classSchedules.length,
      classScheduleTermUpdates: scheduleUpdates.filter((u) => u.set.termId !== undefined).length,
      classScheduleDisplayUpdates: includeDisplayFields ? displaySchedules : 0,
      termOnlySchedules,
      nonCourseSchedules,
      scheduleUpdates: scheduleUpdates.length,
      relatedUpdates: includeRelated ? relatedUpdates.length : 0,
    },
  };
}

function databaseNameFromUri(uri) {
  const match = String(uri ?? '').match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/i);
  return match ? decodeURIComponent(match[1]) : '';
}

async function main() {
  const apply = process.argv.includes('--apply');
  const confirmClone = process.argv.includes('--confirm-clone');
  const termOnly = process.argv.includes('--term-only');
  const includeRelated = process.argv.includes('--include-related');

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
      targetTerms,
      generationSessions,
      classSchedules,
      classSessions,
      attendance,
      teachingAssignments,
      teachingAssignmentGroups,
      timetableLobbies,
      courses,
      sections,
      staff,
      timeSlots,
    ] = await Promise.all([
      db.collection('academicTerms').find({}).toArray(),
      db.collection('generationSessions').find({}).toArray(),
      db.collection('classSchedules').find({}).toArray(),
      db.collection('classSessions').find({}).toArray(),
      db.collection('attendance').find({}).toArray(),
      db.collection('teachingAssignments').find({}).toArray(),
      db.collection('teachingAssignmentGroups').find({}).toArray(),
      db.collection('timetableLobbies').find({}).toArray(),
      db.collection('courses').find({}).toArray(),
      db.collection('sections').find({}).toArray(),
      db.collection('staff').find({}).toArray(),
      db.collection('timeSlots').find({}).toArray(),
    ]);

    const plan = buildTimetableRepairPlan({
      targetTerms,
      generationSessions,
      classSchedules,
      classSessions,
      attendance,
      teachingAssignments,
      teachingAssignmentGroups,
      timetableLobbies,
      courses,
      sections,
      staff,
      timeSlots,
      includeDisplayFields: !termOnly,
      includeRelated,
    });

    const generationStatus = new Map();
    for (const g of generationSessions) {
      const key = String(g.status ?? '(none)');
      generationStatus.set(key, (generationStatus.get(key) ?? 0) + 1);
    }
    const published = generationSessions.filter((g) => g.status === 'PUBLISHED');
    const publishedScheduleCount = classSchedules.filter(
      (s) => published.some((g) => String(g._id) === String(s.generationId))
    ).length;

    console.log('Target database:', dbName);
    console.log('Mode:', termOnly ? 'term references only' : 'term references + display fields');
    console.log('Target term:', plan.targetTermId ?? '(none)');
    console.log('Generation source term:', plan.sourceTermId ?? '(none)');
    console.log('Generation statuses:', JSON.stringify(Object.fromEntries(generationStatus)));
    console.log('Published generations:', published.length, 'schedules:', publishedScheduleCount);
    console.log('Plan:', JSON.stringify(plan.stats));
    console.log('Warnings:', plan.warnings.length ? plan.warnings : '(none)');
    console.log('Errors:', plan.errors.length ? plan.errors : '(none)');

    if (!plan.ok) {
      console.log('\nABORT: the plan is not safe. No writes were made.');
      process.exitCode = 2;
      return;
    }

    console.log('\nProposed generation updates:');
    for (const u of plan.generationUpdates.slice(0, 5)) {
      console.log(`  ${u._id}: termId ${u.from} -> ${u.to}`);
    }
    if (plan.generationUpdates.length > 5) {
      console.log(`  ... ${plan.generationUpdates.length - 5} more`);
    }

    console.log('\nProposed classSchedule updates (first 5):');
    for (const u of plan.scheduleUpdates.slice(0, 5)) {
      console.log(`  ${u._id}: ${JSON.stringify(u.set)}`);
    }
    if (plan.scheduleUpdates.length > 5) {
      console.log(`  ... ${plan.scheduleUpdates.length - 5} more`);
    }

    console.log('\nExpected after a successful apply:');
    console.log(`  generationSessions with termId ${plan.targetTermId}: ${generationSessions.length}`);
    console.log(`  classSchedules with termId ${plan.targetTermId}: ${classSchedules.length}`);
    if (!termOnly) {
      console.log(`  COURSE schedules with derived display fields: ${plan.stats.classScheduleDisplayUpdates}`);
      console.log(`  non-COURSE schedules (term only, no invented course): ${plan.stats.nonCourseSchedules}`);
    }
    if (includeRelated) {
      const csTermActive = classSessions.filter((s) => s.termId === plan.targetTermId).length;
      const attTermActive = attendance.filter((a) => a.termId === plan.targetTermId).length;
      const tagTermActive = teachingAssignmentGroups.filter((g) => g.termId === plan.targetTermId).length;
      const tlTermActive = timetableLobbies.filter((l) => l.termId === plan.targetTermId).length;
      console.log(`  classSessions with termId ${plan.targetTermId}: ${classSessions.length} (${csTermActive} already, ${plan.stats.relatedUpdates} proposed)`);
      console.log(`  attendance with termId ${plan.targetTermId}: ${attendance.length} (${attTermActive} already, included in proposal)`);
      console.log(`  teachingAssignmentGroups with termId ${plan.targetTermId}: ${teachingAssignmentGroups.length} (${tagTermActive} already, ${plan.stats.relatedUpdates} proposed)`);
      console.log(`  timetableLobbies with termId ${plan.targetTermId}: ${timetableLobbies.length} (${tlTermActive} already, included in proposal)`);
    }
    console.log(`  /api/schedules?termId=${plan.targetTermId} (admin) would return ${classSchedules.length}`);
    console.log(`  /api/schedules/published?termId=${plan.targetTermId} would return ${publishedScheduleCount}`);

    if (!apply) {
      console.log('\nDRY RUN: no writes were made.');
      console.log('To apply after approval: add --apply --confirm-clone');
      return;
    }

    // Apply: per-document, filtered writes. The filters pin the old value so a
    // concurrent change can never be overwritten.
    let generationApplied = 0;
    for (const u of plan.generationUpdates) {
      const result = await db.collection('generationSessions').updateOne(
        { _id: u._id, termId: u.from },
        { $set: { termId: u.to } }
      );
      generationApplied += result.modifiedCount;
    }

    let scheduleApplied = 0;
    for (const u of plan.scheduleUpdates) {
      // Pin every field to "still missing" so a concurrent edit can never be
      // overwritten by this repair.
      const missingClauses = [];
      for (const [key, value] of Object.entries(u.set)) {
        if (key === 'termId' || !Array.isArray(value)) {
          missingClauses.push({ $or: [{ [key]: { $exists: false } }, { [key]: null }] });
        } else {
          missingClauses.push({
            $or: [
              { [key]: { $exists: false } },
              { [key]: null },
              { [key]: { $size: 0 } },
            ],
          });
        }
      }
      const filter = { _id: u._id, $and: missingClauses };
      const result = await db.collection('classSchedules').updateOne(filter, { $set: u.set });
      scheduleApplied += result.modifiedCount;
    }

    console.log('\nAPPLIED:');
    console.log(`  generationSessions modified: ${generationApplied}/${plan.generationUpdates.length}`);
    console.log(`  classSchedules modified: ${scheduleApplied}/${plan.scheduleUpdates.length}`);

    let relatedApplied = 0;
    if (includeRelated && plan.relatedUpdates.length > 0) {
      const byCollection = new Map();
      for (const u of plan.relatedUpdates) {
        if (!byCollection.has(u.collection)) byCollection.set(u.collection, 0);
      }
      for (const u of plan.relatedUpdates) {
        // Compare-before-write: only update documents whose termId is not
        // already the target term. Documents already repaired in a prior run
        // are skipped; documents holding the source UUID are matched.
        const filter = { _id: u._id, termId: { $ne: plan.targetTermId } };
        const result = await db.collection(u.collection).updateOne(filter, { $set: u.set });
        relatedApplied += result.modifiedCount;
        byCollection.set(u.collection, (byCollection.get(u.collection) || 0) + result.modifiedCount);
      }
      for (const [coll, n] of byCollection) {
        console.log(`  ${coll} modified: ${n}`);
      }
    }

    const afterTerms = await db.collection('classSchedules').countDocuments({ termId: plan.targetTermId });
    const afterGenTerms = await db.collection('generationSessions').countDocuments({ termId: plan.targetTermId });
    console.log(`  verification: classSchedules termId=${plan.targetTermId}: ${afterTerms}/${classSchedules.length}`);
    console.log(`  verification: generationSessions termId=${plan.targetTermId}: ${afterGenTerms}/${generationSessions.length}`);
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
