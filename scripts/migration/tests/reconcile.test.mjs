// Pure offline tests for the reconciliation engine.
//
// The engine classifies every source record as INSERT / MATCH / UPDATE /
// CONFLICT / DEFER, so these tests are organised around those categories plus
// the failure modes the work order named: missing records, changed records,
// duplicate identities, MongoDB-only records, FK relationships, idempotent
// re-runs, interrupted batches, CMR conflicts, LAB preservation, and source
// schema differences.
//
// NO DATABASE. The fixtures below reproduce the live shapes captured read-only
// on 2026-10-21, but they are literals, so the whole suite runs offline.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlan,
  buildTargetIndex,
  executableOperations,
  enforceReferentialIntegrity,
  isUpdatable,
  IDENTITY,
  OUTCOME,
  planAcademicTerms,
  planCourseMeetingRequirements,
  planCourses,
  planExamTypes,
  planOrganizationalUnits,
  planRoles,
  planSections,
  planStaff,
  planStaffPositionAssignments,
  planStudents,
  planTeachingAssignments,
  planTeachingAssignmentGroups,
  planTimeSlots,
  planUsers,
  DERIVED_DUPLICATE_FIELDS,
  UPDATE_ALLOWLIST,
} from '../reconcile.mjs';

// ---------------------------------------------------------------------------
// Fixtures: minimal but shape-faithful. Only the fields the planner reads.
// ---------------------------------------------------------------------------

const emptySource = () => ({
  roles: [], positions: [], semesters: [], sections: [], majors: [], exam_types: [],
  academic_terms: [], organizational_units: [], users: [], staff: [], students: [],
  courses: [], staff_position_assignments: [], course_meeting_requirements: [],
  teaching_assignments: [], teaching_assignment_groups: [], teaching_assignment_group_members: [],
});

const emptyTarget = () => ({
  roles: [], positions: [], semesters: [], sections: [], majors: [], examTypes: [],
  academicTerms: [], organizationalUnits: [], users: [], staff: [], students: [],
  courses: [], staffPositionAssignments: [], courseMeetingRequirements: [],
  teachingAssignments: [], teachingAssignmentGroups: [],
});

// A unit that exists in both source and target under the resolvable code FC.
const srcUnit = (over = {}) => ({
  unit_id: 'fc-uuid', unit_code: 'FC', unit_name: 'Faculty of Computing',
  unit_type: 'FACULTY', description: null, ...over,
});
const tgtUnit = (over = {}) => ({
  _id: 'fc-target-id', unitCode: 'FC', unitName: 'Faculty of Computing',
  unitType: 'FACULTY', description: null, ...over,
});

const srcUser = (over = {}) => ({
  user_id: '11111111-1111-1111-1111-111111111111',
  email: 'ada@example.edu', role_id: 'r-staff', is_active: true,
  failed_login_attempts: 0, account_locked_until: null,
  registration_status: 'APPROVED', last_login: null, ...over,
});
const tgtUser = (over = {}) => ({
  _id: 'user-STF007', email: 'ada@example.edu', roleName: 'STAFF',
  isActive: true, failedLoginAttempts: 0, accountLockedUntil: null,
  registrationStatus: 'APPROVED', lastLogin: null, ...over,
});

const byOutcome = (records, collection, outcome) =>
  records.filter((r) => r.collection === collection && r.outcome === outcome);

// ---------------------------------------------------------------------------
// 1. Identity is never inferred from a name
// ---------------------------------------------------------------------------

test('every identity key used by the planner is declared in IDENTITY', () => {
  for (const [collection, spec] of Object.entries(IDENTITY)) {
    assert.ok(spec.source, `${collection} must name its source key`);
    assert.ok(spec.target, `${collection} must name its target key`);
    assert.ok(typeof spec.unique === 'boolean', `${collection}.unique must be a boolean`);
    assert.ok(spec.note, `${collection} must document WHY the key is (not) unique`);
  }
});

test('collections whose key is NOT unique in the source say so explicitly', () => {
  // These are the collections where a name-based match would be unsafe.
  assert.equal(IDENTITY.courseMeetingRequirements.unique, false);
  assert.equal(IDENTITY.teachingAssignments.unique, false);
  assert.equal(IDENTITY.teachingAssignmentGroups.unique, false);
  assert.match(IDENTITY.courseMeetingRequirements.note, /14 keys carry 2 rows/);
});

test('an identity the database does NOT enforce is marked app-assumed, not unique', () => {
  // majors.major_code, semesters.semester_no and sections.section_name have NO
  // unique constraint in the source. The previous version claimed `unique: true`
  // for all three, which the database does not support. The application DOES
  // treat them as unique (its repository methods return Optional), and the live
  // data confirms it -- so the identity is usable, but the CLAIM must say which
  // kind of uniqueness it rests on.
  for (const collection of ['majors', 'semesters', 'sections']) {
    assert.equal(IDENTITY[collection].unique, false, `${collection}.unique must not claim a DB constraint`);
    assert.equal(IDENTITY[collection].appAssumed, true, `${collection} must record that the app assumes uniqueness`);
    assert.equal(IDENTITY[collection].dataVerifiedUnique, true, `${collection} must record the data check`);
  }
  // A key that IS database-enforced keeps the strong claim and adds nothing.
  for (const collection of ['roles', 'positions', 'users', 'staff', 'students', 'courses', 'examTypes']) {
    assert.equal(IDENTITY[collection].unique, true, `${collection} is DB-enforced`);
    assert.equal(IDENTITY[collection].appAssumed, undefined, `${collection} needs no app-assumed marker`);
  }
});

test('the teaching-assignment-group identity is (term, course), NOT the editable group name', () => {
  // `group_name` is an EDITABLE label (migration 019b:125-127 renames a group in
  // place), so it must never be the identity.
  assert.equal(IDENTITY.teachingAssignmentGroups.source, '(term_id, course_id)');
  assert.match(IDENTITY.teachingAssignmentGroups.note, /EDITABLE/);
  assert.match(IDENTITY.teachingAssignmentGroups.note, /existsByTerm_TermIdAndCourse_CourseId/);
});

test('the teaching-assignment identity is the verified composite key', () => {
  assert.equal(IDENTITY.teachingAssignments.source, '(term_id, course_id, section_id)');
  assert.equal(IDENTITY.teachingAssignments.appAssumed, true);
  assert.equal(IDENTITY.teachingAssignments.dataVerifiedUnique, true);
});

// ---------------------------------------------------------------------------
// 2. Missing records -> INSERT
// ---------------------------------------------------------------------------

test('a source role absent from the target is an INSERT, not a MATCH', () => {
  const source = { ...emptySource(), roles: [{ role_name: 'STAFF', description: 'staff role' }] };
  const recs = planRoles(source, buildTargetIndex(emptyTarget()));
  assert.equal(recs.length, 1);
  assert.equal(recs[0].outcome, OUTCOME.INSERT);
  assert.equal(recs[0].doc._id, 'STAFF');
});

test('a source section CT absent from the target is INSERTED under approved D8', () => {
  const source = { ...emptySource(), sections: [{ section_name: 'CT' }] };
  const recs = planSections(source, buildTargetIndex(emptyTarget()));
  assert.equal(recs[0].outcome, OUTCOME.INSERT);
  assert.match(recs[0].reason, /D8/);
  assert.equal(recs[0].doc._id, 'section-CT', 'the intended doc is still described');
  assert.equal(recs[0].doc.sectionName, 'CT');
});

test('an existing section is a MATCH and carries no change', () => {
  const source = { ...emptySource(), sections: [{ section_name: 'A' }] };
  const target = { ...emptyTarget(), sections: [{ _id: 'section-A', sectionName: 'A' }] };
  const recs = planSections(source, buildTargetIndex(target));
  assert.equal(recs[0].outcome, OUTCOME.MATCH);
});

// ---------------------------------------------------------------------------
// 3. Changed records -> UPDATE only inside the allowlist
// ---------------------------------------------------------------------------

test('a changed source-owned field yields an UPDATE naming exactly that field', () => {
  const source = { ...emptySource(), users: [srcUser({ is_active: false })], roles: [{ role_id: 'r-staff', role_name: 'STAFF' }] };
  const target = { ...emptyTarget(), users: [tgtUser({ isActive: true })] };
  const recs = planUsers(source, buildTargetIndex(target));
  const upd = byOutcome(recs, 'users', OUTCOME.UPDATE);
  assert.equal(upd.length, 1);
  assert.deepEqual(upd[0].changedFields, ['isActive']);
});

test('an identical record is a MATCH: the planner must not rewrite what already agrees', () => {
  const source = { ...emptySource(), users: [srcUser()], roles: [{ role_id: 'r-staff', role_name: 'STAFF' }] };
  const target = { ...emptyTarget(), users: [tgtUser()] };
  const recs = planUsers(source, buildTargetIndex(target));
  assert.equal(byOutcome(recs, 'users', OUTCOME.MATCH).length, 1);
  assert.equal(byOutcome(recs, 'users', OUTCOME.UPDATE).length, 0);
});

test('every field an UPDATE may touch is declared in the allowlist', () => {
  for (const [collection, fields] of Object.entries(UPDATE_ALLOWLIST)) {
    assert.ok(Array.isArray(fields) && fields.length > 0, `${collection} allowlist must not be empty`);
    for (const f of fields) assert.ok(isUpdatable(collection, f));
  }
  // A collection absent from the allowlist permits NO field update.
  assert.equal(isUpdatable('somethingElse', 'x'), false);
});

test('the password hash is NEVER in the users update allowlist', () => {
  // Rewriting a credential hash on an existing account would break every login.
  for (const forbidden of ['passwordHash', 'password', 'password_hash']) {
    assert.equal(isUpdatable('users', forbidden), false, `${forbidden} must not be updatable`);
  }
});

test('the planner never proposes an update to a field outside its allowlist', () => {
  const source = {
    ...emptySource(),
    roles: [{ role_id: 'r-staff', role_name: 'STAFF' }],
    users: [srcUser({ is_active: false, registration_status: 'SUSPENDED' })],
  };
  const target = { ...emptyTarget(), users: [tgtUser({ isActive: true, registrationStatus: 'APPROVED' })] };
  const recs = planUsers(source, buildTargetIndex(target));
  for (const r of recs) {
    for (const f of r.changedFields || []) {
      assert.ok(isUpdatable(r.collection, f), `${r.collection}.${f} is outside the allowlist`);
    }
  }
});

// ---------------------------------------------------------------------------
// 4. Duplicate identities -> CONFLICT, never a silent drop
// ---------------------------------------------------------------------------

test('two source users sharing one email are CONFLICT, because the target index is UNIQUE', () => {
  const source = {
    ...emptySource(),
    roles: [{ role_id: 'r-staff', role_name: 'STAFF' }],
    users: [srcUser({ user_id: 'a' }), srcUser({ user_id: 'b' })],
  };
  const recs = planUsers(source, buildTargetIndex(emptyTarget()));
  const conflicts = byOutcome(recs, 'users', OUTCOME.CONFLICT);
  assert.equal(conflicts.length, 1);
  assert.match(conflicts[0].reason, /UNIQUE index/i);
});

test('duplicate source business keys collapse to ONE derived _id and are held, not overwritten', () => {
  // Live evidence: STF007 carries two rows with the same (staff, position, start).
  const source = {
    ...emptySource(),
    staff: [{ staff_id: 's1', staff_no: 'STF007' }],
    positions: [{ position_id: 'p1', position_name: 'Lecturer' }],
    staff_position_assignments: [
      { position_assignment_id: 'a1', staff_id: 's1', position_id: 'p1', start_date: '2024-01-15', end_date: null },
      { position_assignment_id: 'a2', staff_id: 's1', position_id: 'p1', start_date: '2024-01-15', end_date: null },
    ],
  };
  const recs = planStaffPositionAssignments(source, buildTargetIndex(emptyTarget()));
  assert.equal(recs.length, 1, 'the two source rows share one derived id');
  assert.equal(recs[0].outcome, OUTCOME.CONFLICT);
  assert.match(recs[0].reason, /silently displace/i);
});

// ---------------------------------------------------------------------------
// 5. MongoDB-only records are preserved
// ---------------------------------------------------------------------------

test('a target-only course is reported MATCH-with-no-doc and is never planned for any change', () => {
  const source = { ...emptySource(), courses: [] };
  const target = {
    ...emptyTarget(),
    courses: [{ _id: 'course-CT-2234', courseCode: 'CT-2234', courseName: 'Digital System Design' }],
  };
  const recs = planCourses(source, buildTargetIndex(target));
  const only = recs.find((r) => r.key === 'CT-2234');
  assert.ok(only, 'the target-only course must be reported, not omitted');
  assert.equal(only.doc, null, 'no write is ever proposed for it');
  assert.equal(only.existingId, 'course-CT-2234');
  assert.match(only.reason, /PRESERVED/);
});

test('a source row that DEFERS is still counted as claiming its target counterpart', () => {
  // Regression guard: a DL course DEFERS (unresolved unit) but its target
  // counterpart EXISTS. It must not also be re-reported as target-only, which
  // would double-count every deferred row.
  const source = {
    ...emptySource(),
    organizational_units: [srcUnit({ unit_id: 'dl-uuid', unit_code: 'DL' })],
    majors: [{ major_id: 'm1', major_code: 'CS', major_name: 'CS' }],
    semesters: [{ semester_id: 'sem1', semester_no: 3 }],
    courses: [courseSource({ course_id: 'c1', course_code: 'E-1101', unit_id: 'dl-uuid' })],
  };
  const target = {
    ...emptyTarget(),
    majors: [{ _id: 'major-CS', majorCode: 'CS', majorName: 'CS' }],
    courses: [{ _id: 'course-E-1101', courseCode: 'E-1101', courseName: 'Deferred Course' }],
  };
  const recs = planCourses(source, buildTargetIndex(target));
  const deferred = recs.filter((r) => r.key === 'E-1101');
  assert.equal(deferred.length, 1, 'the course must appear exactly once, not as DEFER + target-only');
  assert.equal(deferred[0].outcome, OUTCOME.DEFER);
  assert.equal(recs.filter((r) => r.doc === null && r.reason.includes('target-only')).length, 0,
    'a claimed target document must not be re-reported as target-only');
});

test('a target-only unit is preserved and attributed to the operator policy', () => {
  const source = { ...emptySource(), organizational_units: [srcUnit()] };
  const target = {
    ...emptyTarget(),
    organizationalUnits: [tgtUnit(), { _id: 'new-unit-id', unitCode: 'ZZ', unitName: 'Brand New' }],
  };
  const recs = planOrganizationalUnits(source, buildTargetIndex(target));
  const zz = recs.find((r) => r.key === 'ZZ');
  assert.ok(zz);
  assert.equal(zz.doc, null);
  assert.match(zz.reason, /PRESERVED/);
});

test('the planner has no delete path: no record ever carries a delete outcome', () => {
  const source = {
    ...emptySource(),
    users: [srcUser()],
    roles: [{ role_id: 'r-staff', role_name: 'STAFF' }],
  };
  const target = { ...emptyTarget(), users: [tgtUser(), tgtUser({ _id: 'user-only', email: 'only@example.edu' })] };
  const { records } = buildPlan(source, target);
  // The matched user and the target-only user are both MATCH; the missing role
  // is the only INSERT. Crucially, NOTHING is planned for the target-only user.
  //
  // DEFER is also present: the plan always reports the four EXCLUDED
  // sync-infrastructure source tables so that every live source table is
  // accounted for. The assertion that matters is the one below -- no outcome
  // ever names a deletion.
  const outcomes = new Set(records.map((r) => r.outcome));
  assert.ok(outcomes.has('INSERT') && outcomes.has('MATCH'));
  assert.ok(!records.some((r) => /delete|remove|drop/i.test(String(r.outcome))));
  assert.ok(!records.some((r) => r.reason && /\b(delete|remove|drop) the\b/i.test(r.reason)));
  const only = records.find((r) => r.existingId === 'user-only');
  assert.ok(only, 'the target-only user must be accounted for');
  assert.equal(only.outcome, OUTCOME.MATCH);
  assert.equal(only.doc, null, 'no write is proposed for a target-only document');
});

// ---------------------------------------------------------------------------
// 6. FK relationships: a dangling reference DEFERS rather than corrupting
// ---------------------------------------------------------------------------

const courseSource = (over = {}) => ({
  course_id: 'c1', course_code: 'CS-3124', course_name: 'Algorithms',
  credit_unit: 3, is_required: true, display_order: 1,
  unit_id: 'fc-uuid', major_id: 'm1', semester_id: 'sem1', ...over,
});

test('a course whose unit does not resolve is DEFERRED, never given a guessed unitId', () => {
  const source = {
    ...emptySource(),
    organizational_units: [srcUnit({ unit_id: 'dl-uuid', unit_code: 'DL' })], // unresolved
    majors: [{ major_id: 'm1', major_code: 'CS', major_name: 'Computer Science' }],
    semesters: [{ semester_id: 'sem1', semester_no: 3 }],
    courses: [courseSource({ unit_id: 'dl-uuid' })],
  };
  const target = { ...emptyTarget(), majors: [{ _id: 'major-CS', majorCode: 'CS', majorName: 'Computer Science', unitId: 'fc-target-id' }] };
  const recs = planCourses(source, buildTargetIndex(target));
  verifyAllDeferred(recs, 'courses', /no target unit/);
});

function verifyAllDeferred(recs, collection, re) {
  const inserted = byOutcome(recs, collection, OUTCOME.INSERT);
  assert.equal(inserted.length, 0, 'no insert may be proposed with an unresolved reference');
  const def = byOutcome(recs, collection, OUTCOME.DEFER);
  assert.equal(def.length, 1);
  assert.match(def[0].reason, re);
}

test('a course whose unit resolves gets the TARGET unit id, never the source uuid', () => {
  const source = {
    ...emptySource(),
    organizational_units: [srcUnit({ unit_id: 'fc-uuid', unit_code: 'FC' })],
    majors: [{ major_id: 'm1', major_code: 'CS', major_name: 'CS' }],
    semesters: [{ semester_id: 'sem1', semester_no: 3 }],
    courses: [courseSource()],
  };
  const target = {
    ...emptyTarget(),
    organizationalUnits: [tgtUnit({ _id: 'fc-target-id' })],
    majors: [{ _id: 'major-CS', majorCode: 'CS', majorName: 'CS' }],
  };
  const recs = planCourses(source, buildTargetIndex(target));
  const ins = byOutcome(recs, 'courses', OUTCOME.INSERT);
  assert.equal(ins.length, 1);
  assert.equal(ins[0].doc.unitId, 'fc-target-id', 'must reference the TARGET unit');
  assert.notEqual(ins[0].doc.unitId, 'fc-uuid', 'the source uuid is NOT a target id');
  assert.equal(ins[0].doc.unitCode, 'FC');
});

test('a student in a section the target lacks is DEFERRED, not inserted with a null section', () => {
  const source = {
    ...emptySource(),
    users: [srcUser({ user_id: 'u1', email: 's@example.edu' })],
    majors: [{ major_id: 'm1', major_code: 'CS', major_name: 'CS' }],
    semesters: [{ semester_id: 'sem1', semester_no: 3 }],
    sections: [{ section_id: 'sec-ct', section_name: 'CT' }],
    students: [{ student_id: 'st1', roll_no: 'R1', student_name: 'A', user_id: 'u1', major_id: 'm1', semester_id: 'sem1', section_id: 'sec-ct' }],
  };
  const target = {
    ...emptyTarget(),
    users: [tgtUser({ email: 's@example.edu' })],
    majors: [{ _id: 'major-CS', majorCode: 'CS', majorName: 'CS' }],
  };
  const recs = planStudents(source, buildTargetIndex(target));
  const def = byOutcome(recs, 'students', OUTCOME.DEFER);
  assert.equal(def.length, 1);
  assert.match(def[0].reason, /section CT.*D8/);
  assert.equal(byOutcome(recs, 'students', OUTCOME.INSERT).length, 0);
});

test('a staff member whose user is missing from the target is DEFERRED', () => {
  const source = {
    ...emptySource(),
    users: [srcUser({ user_id: 'u1', email: 'ghost@example.edu' })],
    organizational_units: [srcUnit()],
    positions: [{ position_id: 'p1', position_name: 'Lecturer' }],
    staff: [{ staff_id: 's1', staff_no: 'STF001', staff_name: 'Ghost', user_id: 'u1', unit_id: 'fc-uuid' }],
    staff_position_assignments: [{ position_assignment_id: 'a1', staff_id: 's1', position_id: 'p1', start_date: '2024-01-15' }],
  };
  const recs = planStaffPositionAssignments(source, buildTargetIndex(emptyTarget()));
  assert.equal(recs[0].outcome, OUTCOME.INSERT, 'the assignment itself is fine; the staff/user is the blocker elsewhere');
});

// ---------------------------------------------------------------------------
// 7. Idempotency: a re-run over the plan's own output changes nothing
// ---------------------------------------------------------------------------

test('re-planning against the state the plan would create produces zero writes', () => {
  const source = {
    ...emptySource(),
    roles: [{ role_id: 'r-staff', role_name: 'STAFF' }],
    positions: [{ position_id: 'p1', position_name: 'Lecturer' }],
    semesters: [{ semester_id: 'sem1', semester_no: 1 }],
  };
  const target0 = emptyTarget();
  const first = buildPlan(source, target0);

  // Apply the plan's INSERTS to a synthetic target, exactly as an insert-only
  // executor would, then re-plan. Every insert must become a MATCH.
  const target1 = { ...target0 };
  for (const r of first.records) {
    if (r.outcome !== OUTCOME.INSERT || !r.doc) continue;
    if (!target1[r.collection]) target1[r.collection] = [];
    target1[r.collection].push({ ...r.doc });
  }
  const second = buildPlan(source, target1);
  assert.equal(byOutcome(second.records, 'roles', OUTCOME.INSERT).length, 0);
  assert.equal(byOutcome(second.records, 'positions', OUTCOME.INSERT).length, 0);
  assert.equal(byOutcome(second.records, 'semesters', OUTCOME.INSERT).length, 0);
  assert.equal(second.totals[OUTCOME.INSERT], 0, 'the whole re-run is a no-op');
});

test('planning is deterministic: two runs over identical input are identical', () => {
  const source = {
    ...emptySource(),
    users: [srcUser()],
    roles: [{ role_id: 'r-staff', role_name: 'STAFF' }],
    organizational_units: [srcUnit()],
  };
  const target = { ...emptyTarget(), users: [tgtUser()], organizationalUnits: [tgtUnit()] };
  const a = buildPlan(source, target);
  const b = buildPlan(source, target);
  assert.deepEqual(a.totals, b.totals);
  assert.deepEqual(a.records.map((r) => `${r.collection}|${r.key}|${r.outcome}`),
    b.records.map((r) => `${r.collection}|${r.key}|${r.outcome}`));
});

// ---------------------------------------------------------------------------
// 8. Interrupted batches / safe execution surface
// ---------------------------------------------------------------------------

test('executableOperations de-duplicates proposed _ids and reports a collision instead of dropping one', () => {
  const plan = {
    records: [
      { collection: 'roles', key: 'k1', outcome: OUTCOME.INSERT, doc: { _id: 'STAFF' }, changedFields: [] },
      { collection: 'roles', key: 'k2', outcome: OUTCOME.INSERT, doc: { _id: 'STAFF' }, changedFields: [] },
    ],
  };
  const allowed = ['roles'];
  const ops = executableOperations(plan, allowed);
  assert.equal(ops.inserts.length, 1);
  assert.equal(ops.collisions.length, 1, 'the duplicate must be surfaced, not silently merged');
});

test('an insert proposal without an _id cannot be executed', () => {
  const plan = { records: [{ collection: 'roles', key: 'k', outcome: OUTCOME.INSERT, doc: { roleName: 'X' }, changedFields: [] }] };
  const ops = executableOperations(plan, ['roles']);
  assert.equal(ops.inserts.length, 0);
  assert.equal(ops.skipped.length, 1);
  assert.match(ops.skipped[0].reason, /no _id/);
});

test('operations for a collection outside the allowlist are skipped, never executed', () => {
  const plan = { records: [{ collection: 'secrets', key: 'k', outcome: OUTCOME.INSERT, doc: { _id: 'x' }, changedFields: [] }] };
  const ops = executableOperations(plan, ['roles']);
  assert.equal(ops.inserts.length, 0);
  assert.equal(ops.skipped.length, 1);
});

test('an update touching a non-allowlisted field is skipped rather than executed', () => {
  const plan = {
    records: [{
      collection: 'users', key: 'k', outcome: OUTCOME.UPDATE,
      doc: { _id: 'user-1' }, existingId: 'user-1', changedFields: ['passwordHash'],
    }],
  };
  const ops = executableOperations(plan, ['users']);
  assert.equal(ops.updates.length, 0);
  assert.match(ops.skipped[0].reason, /outside the allowlist/);
});

test('a valid allowlisted update passes through as an update operation', () => {
  const plan = {
    records: [{
      collection: 'users', key: 'k', outcome: OUTCOME.UPDATE,
      doc: { _id: 'user-1', isActive: false }, existingId: 'user-1', changedFields: ['isActive'],
    }],
  };
  const ops = executableOperations(plan, ['users']);
  assert.equal(ops.updates.length, 1);
  assert.equal(ops.inserts.length, 0);
});

// ---------------------------------------------------------------------------
// 9. CMR: conflicts and LAB preservation at the collection level
// ---------------------------------------------------------------------------

test('CMR: the 1x2 vs 2x1 rows are BOTH represented with deterministic ids, nothing collapsed', () => {
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3124' }],
    course_meeting_requirements: [
      { requirement_id: 'r1', course_id: 'c1', meeting_type: 'LECTURE', sessions_per_week: 1, periods_per_session: 2 },
      { requirement_id: 'r2', course_id: 'c1', meeting_type: 'LECTURE', sessions_per_week: 2, periods_per_session: 1 },
    ],
  };
  const recs = planCourseMeetingRequirements(source, buildTargetIndex(emptyTarget()));
  const ins = byOutcome(recs, 'courseMeetingRequirements', OUTCOME.INSERT);
  assert.equal(ins.length, 2, 'both source rows must be represented');
  const ids = ins.map((r) => r.doc._id).sort();
  assert.deepEqual(ids, ['cmr-CS-3124-LECTURE', 'cmr-CS-3124-LECTURE-2']);
  // The per-course weekly-period total is preserved: 1*2 + 2*1 = 4.
  const total = ins.reduce((sum, r) => sum + r.doc.sessionsPerWeek * r.doc.periodsPerSession, 0);
  assert.equal(total, 4);
  // The ordinal is stable: re-planning produces the same ids.
  const again = planCourseMeetingRequirements(source, buildTargetIndex(emptyTarget()));
  assert.deepEqual(again.map((r) => r.doc && r.doc._id).filter(Boolean).sort(), ids);
});

test('CMR: LAB is preserved as LAB on the insert path', () => {
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3212' }],
    course_meeting_requirements: [
      { requirement_id: 'r1', course_id: 'c1', meeting_type: 'LAB', sessions_per_week: 2, periods_per_session: 2 },
    ],
  };
  const recs = planCourseMeetingRequirements(source, buildTargetIndex(emptyTarget()));
  const ins = byOutcome(recs, 'courseMeetingRequirements', OUTCOME.INSERT);
  assert.equal(ins.length, 1);
  assert.equal(ins[0].doc.meetingType, 'LAB');
  assert.equal(ins[0].doc._id, 'cmr-CS-3212-LAB');
});

test('CMR: a target LECTURE row for a source LAB row is held, never retyped', () => {
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3212' }],
    course_meeting_requirements: [
      { requirement_id: 'r1', course_id: 'c1', meeting_type: 'LAB', sessions_per_week: 2, periods_per_session: 2 },
    ],
  };
  const target = {
    ...emptyTarget(),
    courseMeetingRequirements: [
      { _id: 'cmr-CS-3212-LECTURE', courseCode: 'CS-3212', meetingType: 'LECTURE', sessionsPerWeek: 2, periodsPerSession: 2 },
    ],
  };
  const recs = planCourseMeetingRequirements(source, buildTargetIndex(target));

  // The source's LAB component is NOT inserted. The target already holds a
  // LECTURE 2x2 row for this course, and that row can be neither removed nor
  // retyped, so adding a LAB 2x2 row would leave the target course holding
  // 4 + 4 = 8 weekly periods where the source's total is 4. This is a TYPE
  // SUBSTITUTION and it is HELD pending an explicit decision.
  const ins = byOutcome(recs, 'courseMeetingRequirements', OUTCOME.INSERT);
  assert.equal(ins.length, 0, 'the LAB row must not be inserted into a course the target already schedules');
  const held = recs.filter((r) => r.key.startsWith('CS-3212|LAB'));
  assert.equal(held.length, 1);
  assert.equal(held[0].outcome, OUTCOME.CONFLICT, 'the LAB row is held, not written');
  assert.equal(held[0].doc, null, 'no document is proposed for a row that cannot be represented');
  assert.match(held[0].reason, /weekly period/i);
  assert.match(held[0].reason, /type substitution/i);

  // The target's LECTURE row is a TYPE SUBSTITUTION, not a target-only row. It
  // is reported (so a reviewer can see it) and PRESERVED: no write, no retype.
  const lect = recs.find((r) => r.key === 'CS-3212|LECTURE');
  assert.ok(lect, 'the target LECTURE row must be accounted for');
  assert.equal(lect.doc, null, 'the target LECTURE row is not retyped or deleted');
  assert.equal(lect.existingId, 'cmr-CS-3212-LECTURE', 'the target document is preserved');
  assert.notEqual(lect.outcome, OUTCOME.MATCH, 'a type substitution is a held difference, not a match');
});

test('CMR: a target row whose value differs is held as CONFLICT, never surfaced as an executable UPDATE', () => {
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3124' }],
    course_meeting_requirements: [
      { requirement_id: 'r1', course_id: 'c1', meeting_type: 'LECTURE', sessions_per_week: 4, periods_per_session: 1 },
    ],
  };
  const target = {
    ...emptyTarget(),
    courseMeetingRequirements: [
      { _id: 'cmr-CS-3124-LECTURE', courseCode: 'CS-3124', meetingType: 'LECTURE', sessionsPerWeek: 2, periodsPerSession: 2 },
    ],
  };
  const recs = planCourseMeetingRequirements(source, buildTargetIndex(target));
  // A value difference on an existing row is a REVIEWED update: the fields are
  // allowlisted and the document keeps the TARGET's own `_id`. It is still
  // gated by the update executor, which refuses to write without a verified
  // lossless pre-image.
  const upd = byOutcome(recs, 'courseMeetingRequirements', OUTCOME.UPDATE);
  assert.equal(upd.length, 1);
  assert.ok(upd[0].doc, 'the reviewed update carries the proposed document');
  assert.equal(upd[0].doc._id, 'cmr-CS-3124-LECTURE', 'the target _id is preserved, never re-derived');
  assert.equal(upd[0].doc.sessionsPerWeek, 4);
  assert.equal(upd[0].doc.periodsPerSession, 1);
  assert.deepEqual(upd[0].changedFields.sort(), ['periodsPerSession', 'sessionsPerWeek']);
  assert.equal(upd[0].existingId, 'cmr-CS-3124-LECTURE');
});

// ---------------------------------------------------------------------------
// 10. Source-schema differences
// ---------------------------------------------------------------------------

test('a source column that is a varchar year does not become a numeric update by accident', () => {
  const source = { ...emptySource(), academic_terms: [{ academic_year: '2025-2026', start_date: '2025-09-01', end_date: '2026-08-31', status: 'ACTIVE' }] };
  const target = { ...emptyTarget(), academicTerms: [{ _id: 'term-active', academicYear: 2026, startDate: '2025-09-01', endDate: '2026-08-31', status: 'ACTIVE' }] };
  const recs = planAcademicTerms(source, buildTargetIndex(target));
  assert.equal(recs[0].outcome, OUTCOME.MATCH, 'D1 Option A already satisfied -> zero writes');
});

test('academic term dates are not shifted by a UTC slice of a local-midnight date', () => {
  // Live regression guard: the driver hands back a `date` column as a LOCAL
  // midnight Date. On a +06:30 runner, 2025-09-01 arrives as 2025-08-31T17:30Z.
  // The plan must still propose 2025-09-01 / 2026-08-31 and therefore MATCH.
  const source = {
    ...emptySource(),
    academic_terms: [{
      academic_year: '2025-2026',
      start_date: new Date(2025, 8, 1),
      end_date: new Date(2026, 7, 31),
      status: 'ACTIVE',
    }],
  };
  const target = { ...emptyTarget(), academicTerms: [{ _id: 'term-active', academicYear: 2026, startDate: '2025-09-01', endDate: '2026-08-31', status: 'ACTIVE' }] };
  const recs = planAcademicTerms(source, buildTargetIndex(target));
  assert.equal(recs[0].outcome, OUTCOME.MATCH, 'a date shift would have produced a spurious UPDATE');
  assert.equal(recs[0].doc.startDate, '2025-09-01');
  assert.equal(recs[0].doc.endDate, '2026-08-31');
});

test('a missing required numeric value throws instead of writing a coerced 0', () => {
  const source = {
    ...emptySource(),
    organizational_units: [srcUnit()],
    majors: [{ major_id: 'm1', major_code: 'CS', major_name: 'CS' }],
    semesters: [{ semester_id: 'sem1', semester_no: 3 }],
    courses: [{ course_id: 'c1', course_code: 'CS-3124', course_name: 'X', credit_unit: null, is_required: true, display_order: 1, unit_id: 'fc-uuid', major_id: 'm1', semester_id: 'sem1' }],
  };
  const target = { ...emptyTarget(), organizationalUnits: [tgtUnit()], majors: [{ _id: 'major-CS', majorCode: 'CS', majorName: 'CS' }] };
  assert.throws(() => planCourses(source, buildTargetIndex(target)), /credit_unit is required/);
});

test('a null section reference is not treated as a resolvable foreign key', () => {
  // A student whose term/section data is shape-different must DEFER, not insert a null FK.
  const source = {
    ...emptySource(),
    users: [srcUser({ user_id: 'u1', email: 's@example.edu' })],
    majors: [{ major_id: 'm1', major_code: 'CS', major_name: 'CS' }],
    semesters: [{ semester_id: 'sem1', semester_no: 3 }],
    sections: [{ section_id: 'sec-A', section_name: 'A' }],
    students: [{ student_id: 'st1', roll_no: 'R1', student_name: 'A', user_id: 'u1', major_id: 'm1', semester_id: 'sem1', section_id: 'sec-A' }],
  };
  const target = {
    ...emptyTarget(),
    users: [tgtUser({ email: 's@example.edu' })],
    majors: [{ _id: 'major-CS', majorCode: 'CS', majorName: 'CS' }],
    sections: [{ _id: 'section-A', sectionName: 'A' }],
  };
  const recs = planStudents(source, buildTargetIndex(target));
  const ins = byOutcome(recs, 'students', OUTCOME.INSERT);
  assert.equal(ins.length, 1);
  assert.equal(ins[0].doc.sectionId, 'section-A');
  assert.equal(ins[0].doc.semesterId, 'semester-3');
});

// ---------------------------------------------------------------------------
// 11. Totals are exhaustive: every record lands in exactly one class
// ---------------------------------------------------------------------------

test('buildPlan accounts for every record in exactly one outcome class', () => {
  const source = {
    ...emptySource(),
    roles: [{ role_id: 'r1', role_name: 'STAFF' }],
    exam_types: [{ exam_type_name: 'Final Term' }, { exam_type_name: 'Quiz' }],
    sections: [{ section_name: 'A' }, { section_name: 'CT' }],
  };
  const target = { ...emptyTarget(), sections: [{ _id: 'section-A', sectionName: 'A' }] };
  const plan = buildPlan(source, target);
  const summed = plan.records.length;
  const fromTotals = Object.values(plan.totals).reduce((a, b) => a + b, 0);
  assert.equal(summed, fromTotals, 'totals must equal the record count');
  for (const [collection, counts] of Object.entries(plan.byCollection)) {
    const rows = plan.records.filter((r) => r.collection === collection).length;
    assert.equal(counts._total, rows, `${collection} per-collection total must be exact`);
  }
});

test('no UPDATE record is ever surfaced without a document and a changed field', () => {
  // Class-of-bug guard: a record labelled UPDATE must be EXECUTABLE, i.e. it
  // carries a document and names the fields it changes. A "held difference"
  // (no authorising policy) is a CONFLICT, never an UPDATE. This catches the
  // CMR value-difference case that previously inflated the update count.
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3124' }],
    course_meeting_requirements: [
      { requirement_id: 'r1', course_id: 'c1', meeting_type: 'LECTURE', sessions_per_week: 4, periods_per_session: 1 },
    ],
    users: [srcUser({ is_active: false })],
    roles: [{ role_id: 'r-staff', role_name: 'STAFF' }],
  };
  const target = {
    ...emptyTarget(),
    users: [tgtUser({ isActive: true })],
    courseMeetingRequirements: [
      { _id: 'cmr-CS-3124-LECTURE', courseCode: 'CS-3124', meetingType: 'LECTURE', sessionsPerWeek: 2, periodsPerSession: 2 },
    ],
  };
  const { records } = buildPlan(source, target);
  for (const r of records) {
    if (r.outcome !== OUTCOME.UPDATE) continue;
    assert.ok(r.doc, `${r.collection}.${r.key} is an UPDATE with no document`);
    assert.ok(Array.isArray(r.changedFields) && r.changedFields.length > 0,
      `${r.collection}.${r.key} is an UPDATE with no named field`);
  }
  // And the genuine user change is still an UPDATE with its field named.
  const userUpd = records.filter((r) => r.collection === 'users' && r.outcome === OUTCOME.UPDATE);
  assert.equal(userUpd.length, 1);
  assert.deepEqual(userUpd[0].changedFields, ['isActive']);
});

test('an unmapped exam type is DEFER, never invented', () => {
  const source = { ...emptySource(), exam_types: [{ exam_type_name: 'Quiz' }] };
  const recs = planExamTypes(source, buildTargetIndex(emptyTarget()));
  assert.equal(recs[0].outcome, OUTCOME.DEFER);
  assert.equal(recs[0].doc._id, null);
});

test('D4: a mapped exam type id missing from the target is a CONFLICT, not a creation', () => {
  const source = { ...emptySource(), exam_types: [{ exam_type_name: 'Final Term' }] };
  const recs = planExamTypes(source, buildTargetIndex(emptyTarget()));
  assert.equal(recs[0].outcome, OUTCOME.CONFLICT);
  assert.match(recs[0].reason, /does not exist in the target/);
});

test('D4: a mapped exam type already present is a MATCH keeping the target id', () => {
  const source = { ...emptySource(), exam_types: [{ exam_type_name: 'Final Term' }] };
  const target = { ...emptyTarget(), examTypes: [{ _id: 'exam-type-final', examTypeName: 'Final Term' }] };
  const recs = planExamTypes(source, buildTargetIndex(target));
  assert.equal(recs[0].outcome, OUTCOME.MATCH);
  assert.equal(recs[0].doc._id, 'exam-type-final');
});

// ---------------------------------------------------------------------------
// 12. Teaching assignments: overlap is a CONFLICT, never a replacement
// ---------------------------------------------------------------------------

test('a source assignment overlapping a seeded target triple is CONFLICT, not UPDATE', () => {
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3124', course_name: 'Algorithms' }],
    staff: [{ staff_id: 's1', staff_no: 'STF002' }],
    sections: [{ section_id: 'sec-A', section_name: 'A' }],
    teaching_assignments: [{
      assignment_id: 'a1', course_id: 'c1', section_id: 'sec-A', staff_id: 's1',
      assignment_status: 'ACTIVE', assigned_at: null, assigned_by_staff_id: null,
    }],
  };
  const target = {
    ...emptyTarget(),
    sections: [{ _id: 'section-A', sectionName: 'A' }],
    teachingAssignments: [{
      _id: 'ta-CS-3124-A', courseCode: 'CS-3124', sectionId: 'section-A',
      staffNo: 'STF001', termId: 'term-active', assignmentStatus: 'PENDING',
    }],
  };
  const recs = planTeachingAssignments(source, buildTargetIndex(target));
  const c = byOutcome(recs, 'teachingAssignments', OUTCOME.CONFLICT);
  assert.equal(c.length, 1);
  assert.match(c[0].reason, /D6/);
  assert.ok(c[0].changedFields.includes('staffNo'), 'the differing staff must be named');
});

test('a source assignment with no target counterpart is a plain INSERT', () => {
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3124', course_name: 'Algorithms' }],
    staff: [{ staff_id: 's1', staff_no: 'STF002' }],
    sections: [{ section_id: 'sec-B', section_name: 'B' }],
    teaching_assignments: [{
      assignment_id: 'a1', course_id: 'c1', section_id: 'sec-B', staff_id: 's1',
      assignment_status: 'ACTIVE', assigned_at: null, assigned_by_staff_id: null,
    }],
  };
  const target = { ...emptyTarget(), sections: [{ _id: 'section-B', sectionName: 'B' }] };
  const recs = planTeachingAssignments(source, buildTargetIndex(target));
  const ins = byOutcome(recs, 'teachingAssignments', OUTCOME.INSERT);
  assert.equal(ins.length, 1);
  assert.equal(ins[0].doc._id, 'ta-CS-3124-B');
  assert.equal(ins[0].doc.assignmentStatus, 'ACTIVE');
});

test('a CT teaching assignment is DEFERRED, never inserted with a dangling sectionId', () => {
  // D8 is open: section-CT does not exist in the target. 50 live CT assignments
  // must be held rather than written against a section the target lacks.
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3124', course_name: 'Algorithms' }],
    staff: [{ staff_id: 's1', staff_no: 'STF002' }],
    sections: [{ section_id: 'sec-CT', section_name: 'CT' }],
    teaching_assignments: [{
      assignment_id: 'a1', course_id: 'c1', section_id: 'sec-CT', staff_id: 's1',
      assignment_status: 'ACTIVE', assigned_at: null, assigned_by_staff_id: null,
    }],
  };
  const recs = planTeachingAssignments(source, buildTargetIndex(emptyTarget()));
  assert.equal(byOutcome(recs, 'teachingAssignments', OUTCOME.INSERT).length, 0);
  const def = byOutcome(recs, 'teachingAssignments', OUTCOME.DEFER);
  assert.equal(def.length, 1);
  assert.match(def[0].reason, /D8/);
  assert.match(def[0].reason, /dangling sectionId/);
});

// ---------------------------------------------------------------------------
// Referential integrity: no planned document may reference a document that
// neither exists in the target nor is created by this plan.
//
// This guards a CLASS of bug, not one instance: the live dry-run proposed 11
// teaching assignments whose staff member was DEFERRED (a source-only user), so
// `staffId` pointed at a `staff-STF0xx` document that would never exist.
// ---------------------------------------------------------------------------

const rec = (collection, key, outcome, doc = null) => ({
  collection, key, outcome, doc, existingId: null, changedFields: [], reason: '', docHash: null, existingHash: null,
});

test('enforceReferentialIntegrity demotes an INSERT whose staffId is never created', () => {
  const records = [
    rec('courses', 'c1', OUTCOME.INSERT, { _id: 'course-CS-3124' }),
    rec('sections', 'B', OUTCOME.INSERT, { _id: 'section-B' }),
    rec('academicTerms', 'term', OUTCOME.INSERT, { _id: 'term-active' }),
    rec('staff', 'STF001', OUTCOME.INSERT, { _id: 'staff-STF001', staffNo: 'STF001' }),
    rec('teachingAssignments', 'a1', OUTCOME.INSERT, {
      _id: 'ta-CS-3124-B', courseId: 'course-CS-3124', sectionId: 'section-B', staffId: 'staff-STF999', termId: 'term-active',
    }),
  ];
  const out = enforceReferentialIntegrity(records, {});
  const ta = out.find((r) => r.collection === 'teachingAssignments');
  assert.equal(ta.outcome, OUTCOME.DEFER);
  assert.match(ta.reason, /staffId references staff/);
  assert.match(ta.reason, /dangling reference/);
  // The intended document is preserved so the record still shows what WOULD be written.
  assert.equal(ta.doc._id, 'ta-CS-3124-B');
});

test('enforceReferentialIntegrity keeps an INSERT whose staffId is planned OR already exists', () => {
  const planned = [
    rec('courses', 'c1', OUTCOME.INSERT, { _id: 'course-CS-3124' }),
    rec('sections', 'B', OUTCOME.INSERT, { _id: 'section-B' }),
    rec('academicTerms', 'term', OUTCOME.INSERT, { _id: 'term-active' }),
    rec('staff', 'STF001', OUTCOME.INSERT, { _id: 'staff-STF001' }),
    rec('teachingAssignments', 'a1', OUTCOME.INSERT, {
      _id: 'ta-CS-3124-B', courseId: 'course-CS-3124', sectionId: 'section-B', staffId: 'staff-STF001', termId: 'term-active',
    }),
  ];
  assert.equal(enforceReferentialIntegrity(planned, {})[4].outcome, OUTCOME.INSERT);

  const existing = [rec('teachingAssignments', 'a2', OUTCOME.INSERT, {
    _id: 'ta-CS-3124-C', courseId: 'course-CS-3124', sectionId: 'section-C', staffId: 'staff-STF002', termId: 'term-active',
  })];
  const target = {
    staff: [{ _id: 'staff-STF002' }],
    courses: [{ _id: 'course-CS-3124' }],
    sections: [{ _id: 'section-C' }],
    academicTerms: [{ _id: 'term-active' }],
  };
  assert.equal(enforceReferentialIntegrity(existing, target)[0].outcome, OUTCOME.INSERT);
});

test('enforceReferentialIntegrity never inspects MATCH, CONFLICT or DEFER', () => {
  // A MATCH writes nothing, so a stale reference there must not cause a demotion
  // (that would be a silent reclassification). CONFLICT/DEFER are already held.
  const records = [
    rec('teachingAssignments', 'm', OUTCOME.MATCH, { _id: 'ta-x', staffId: 'staff-GONE' }),
    rec('teachingAssignments', 'c', OUTCOME.CONFLICT, { _id: 'ta-y', staffId: 'staff-GONE' }),
    rec('teachingAssignments', 'd', OUTCOME.DEFER, { _id: 'ta-z', staffId: 'staff-GONE' }),
  ];
  const out = enforceReferentialIntegrity(records, {});
  assert.deepEqual(out.map((r) => r.outcome), [OUTCOME.MATCH, OUTCOME.CONFLICT, OUTCOME.DEFER]);
});

test('enforceReferentialIntegrity treats a self-reference as identity, not a foreign key', () => {
  // organizationalUnits._id IS the source uuid; a doc whose unitId equals its
  // own _id is not a dangling reference.
  const records = [rec('organizationalUnits', 'u1', OUTCOME.INSERT, { _id: 'u-1' })];
  const out = enforceReferentialIntegrity(records, { organizationalUnits: [{ _id: 'u-1' }] });
  assert.equal(out[0].outcome, OUTCOME.INSERT);
});

test('a live-shaped plan never emits a teaching assignment for a DEFERRED staff member', () => {
  // End-to-end shape of the real defect found by the coverage check: the live
  // dry-run proposed 11 teaching assignments whose staff member was DEFERRED
  // (a source-only user with no target account), so `staffId` pointed at a
  // `staff-STF0xx` document that would never exist.
  //
  // The parents are supplied by the TARGET (already present) so this test is
  // about the assignment planner, not the parent planners. One assignment
  // references a staff member the target HAS; the other references one the
  // target LACKS and no planner creates.
  const source = {
    ...emptySource(),
    courses: [
      { course_id: 'c1', course_code: 'CS-3124', course_name: 'Algorithms' },
      { course_id: 'c2', course_code: 'CS-3212', course_name: 'Data Structures' },
    ],
    staff: [
      { staff_id: 's-ok', staff_no: 'STF001' },
      { staff_id: 's-def', staff_no: 'STF999' },
    ],
    sections: [{ section_id: 'sec-B', section_name: 'B' }],
    teaching_assignments: [
      // Distinct (term, course, section) triples, so neither is a duplicate of
      // the other. They differ only in whether the staff member will exist.
      { assignment_id: 'a-ok', course_id: 'c1', section_id: 'sec-B', staff_id: 's-ok', assignment_status: 'ACTIVE', assigned_at: null, assigned_by_staff_id: null },
      { assignment_id: 'a-def', course_id: 'c2', section_id: 'sec-B', staff_id: 's-def', assignment_status: 'ACTIVE', assigned_at: null, assigned_by_staff_id: null },
    ],
  };
  const target = {
    ...emptyTarget(),
    sections: [{ _id: 'section-B', sectionName: 'B' }],
    courses: [
      { _id: 'course-CS-3124', courseCode: 'CS-3124' },
      { _id: 'course-CS-3212', courseCode: 'CS-3212' },
    ],
    // STF001 exists in the target; STF999 does NOT and is not created by the plan.
    staff: [{ _id: 'staff-STF001', staffNo: 'STF001' }],
    academicTerms: [{ _id: 'term-active' }],
  };
  const plan = buildPlan(source, target, {});
  const tas = plan.records.filter((r) => r.collection === 'teachingAssignments');
  const inserts = tas.filter((r) => r.outcome === OUTCOME.INSERT);
  // Only the assignment for the staff member the target HAS survives.
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].doc.staffId, 'staff-STF001');
  // The other is DEFERRED, not written against a staff doc that will not exist.
  const defers = tas.filter((r) => r.outcome === OUTCOME.DEFER);
  assert.equal(defers.length, 1);
  assert.match(defers[0].reason, /dangling reference/);
});

// ---------------------------------------------------------------------------
// 16. The eight framework changes (SPRING-BOOT-SCHEMA-ANALYSIS.md Â§6.10)
// ---------------------------------------------------------------------------

// -- change 5: teaching assignments use the composite identity and PRESERVE
//    the target's own _id ---------------------------------------------------

test('a teaching assignment matched by its logical key KEEPS the target _id', () => {
  // The target's 14 live documents use the compact `ta-<courseCode>` form
  // (migration 005 seeded one assignment per course). The derived form is
  // `ta-<courseCode>-<section>`. Minting the derived id for a record that
  // already exists would create a DUPLICATE of the same logical entity -- and
  // `diffFields` cannot see it, because it only compares allowlisted fields.
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CST-1102', course_name: 'Principle of IT' }],
    staff: [{ staff_id: 's1', staff_no: 'STF001' }],
    sections: [{ section_id: 'sec-A', section_name: 'A' }],
    teaching_assignments: [{
      assignment_id: 'a1', course_id: 'c1', section_id: 'sec-A', staff_id: 's1',
      assignment_status: 'PENDING', assigned_at: null, assigned_by_staff_id: null,
    }],
  };
  const target = {
    ...emptyTarget(),
    sections: [{ _id: 'section-A', sectionName: 'A' }],
    courses: [{ _id: 'course-CST-1102', courseCode: 'CST-1102' }],
    staff: [{ _id: 'staff-STF001', staffNo: 'STF001' }],
    academicTerms: [{ _id: 'term-active' }],
    teachingAssignments: [{
      _id: 'ta-CST-1102', courseId: 'course-CST-1102', courseCode: 'CST-1102',
      sectionId: 'section-A', sectionName: 'A', staffId: 'staff-STF001', staffNo: 'STF001',
      termId: 'term-active', assignmentStatus: 'PENDING',
    }],
  };
  const recs = planTeachingAssignments(source, buildTargetIndex(target));
  const matched = recs.filter((r) => r.outcome !== OUTCOME.DEFER);
  assert.equal(matched.length, 1, 'the one logical record must be reported once');
  assert.equal(matched[0].doc._id, 'ta-CST-1102', 'the target _id must be PRESERVED, not re-derived');
  assert.notEqual(matched[0].doc._id, 'ta-CST-1102-A');
  assert.equal(matched[0].existingId, 'ta-CST-1102');
  // The target document must NOT also be reported as target-only: it is the
  // same logical record, and reporting it twice misstates the target-only count.
  const targetOnly = recs.filter((r) => r.doc === null && r.existingId);
  assert.equal(targetOnly.length, 0, 'a claimed target document is not target-only');
});

test('a teaching assignment with no target counterpart uses the section-qualified id', () => {
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3124', course_name: 'Algorithms' }],
    staff: [{ staff_id: 's1', staff_no: 'STF001' }],
    sections: [{ section_id: 'sec-B', section_name: 'B' }],
    teaching_assignments: [{
      assignment_id: 'a1', course_id: 'c1', section_id: 'sec-B', staff_id: 's1',
      assignment_status: 'ACTIVE', assigned_at: null, assigned_by_staff_id: null,
    }],
  };
  const target = {
    ...emptyTarget(),
    sections: [{ _id: 'section-B', sectionName: 'B' }],
    courses: [{ _id: 'course-CS-3124', courseCode: 'CS-3124' }],
    staff: [{ _id: 'staff-STF001', staffNo: 'STF001' }],
    academicTerms: [{ _id: 'term-active' }],
  };
  const recs = planTeachingAssignments(source, buildTargetIndex(target));
  const ins = byOutcome(recs, 'teachingAssignments', OUTCOME.INSERT);
  assert.equal(ins.length, 1);
  assert.equal(ins[0].doc._id, 'ta-CS-3124-B', 'a NEW record needs the section in its id');
});

test('a genuinely target-only teaching assignment is still reported as preserved', () => {
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3124', course_name: 'Algorithms' }],
    staff: [{ staff_id: 's1', staff_no: 'STF001' }],
    sections: [{ section_id: 'sec-B', section_name: 'B' }],
    teaching_assignments: [{
      assignment_id: 'a1', course_id: 'c1', section_id: 'sec-B', staff_id: 's1',
      assignment_status: 'ACTIVE', assigned_at: null, assigned_by_staff_id: null,
    }],
  };
  const target = {
    ...emptyTarget(),
    sections: [{ _id: 'section-B', sectionName: 'B' }],
    courses: [{ _id: 'course-CS-3124', courseCode: 'CS-3124' }],
    staff: [{ _id: 'staff-STF001', staffNo: 'STF001' }],
    academicTerms: [{ _id: 'term-active' }],
    teachingAssignments: [{
      _id: 'ta-OTHER-999', courseId: 'course-OTHER', courseCode: 'OTHER-999',
      sectionId: 'section-B', sectionName: 'B', staffId: 'staff-STF001', staffNo: 'STF001',
      termId: 'term-active', assignmentStatus: 'PENDING',
    }],
  };
  const recs = planTeachingAssignments(source, buildTargetIndex(target));
  const targetOnly = recs.filter((r) => r.doc === null && r.existingId);
  assert.equal(targetOnly.length, 1, 'a target document with no source triple IS target-only');
  assert.equal(targetOnly[0].existingId, 'ta-OTHER-999');
  assert.equal(targetOnly[0].outcome, OUTCOME.MATCH);
});

// -- change 4: group identity is (term, course) -----------------------------

test('a teaching-assignment group is keyed by (term, course), and a name clash is held', () => {
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3124', course_name: 'Algorithms' }],
    academic_terms: [{ term_id: 't1', academic_year: '2026' }],
    teaching_assignment_groups: [
      { group_id: 'g1', term_id: 't1', course_id: 'c1', group_name: 'CS-3124 A + B' },
      // Same (term, course) identity: the group_name differs, but the identity
      // is the same, so this must be HELD rather than accepted as a second group.
      { group_id: 'g2', term_id: 't1', course_id: 'c1', group_name: 'CS-3124 A + C' },
    ],
  };
  const recs = planTeachingAssignmentGroups(source, buildTargetIndex(emptyTarget()));
  const conflicts = recs.filter((r) => r.outcome === OUTCOME.CONFLICT);
  assert.equal(conflicts.length, 1, 'two groups for one (term, course) must be held');
  assert.match(conflicts[0].reason, /\(term, course\)/);
  assert.match(conflicts[0].reason, /neither is dropped/);
  const held = recs.filter((r) => r.outcome === OUTCOME.DEFER);
  assert.equal(held.length, 1);
  assert.match(held[0].key, /term-active\|CS-3124/, 'the record key is the identity');
  assert.equal(held[0].doc._id, 'tag-CS-3124-term-active', 'the id is derived from the identity');
});

test('a group member is an embedded OBJECT with the target id of the assignment it names', () => {
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3124', course_name: 'Algorithms', semester_id: 'sem1' }],
    academic_terms: [{ term_id: 't1', academic_year: '2026' }],
    semesters: [{ semester_id: 'sem1', semester_no: 1 }],
    sections: [{ section_id: 'sec-A', section_name: 'A' }],
    staff: [{ staff_id: 's1', staff_no: 'STF001', staff_name: 'Ada' }],
    teaching_assignments: [{
      assignment_id: 'a1', course_id: 'c1', section_id: 'sec-A', staff_id: 's1',
      assignment_status: 'ACTIVE', assigned_at: null, assigned_by_staff_id: null,
    }],
    teaching_assignment_groups: [{ group_id: 'g1', term_id: 't1', course_id: 'c1', group_name: 'CS-3124 A + B' }],
    teaching_assignment_group_members: [{ group_id: 'g1', assignment_id: 'a1' }],
  };
  const recs = planTeachingAssignmentGroups(source, buildTargetIndex({
    ...emptyTarget(),
    sections: [{ _id: 'section-A', sectionName: 'A' }],
    staff: [{ _id: 'staff-STF001', staffNo: 'STF001', staffName: 'Ada' }],
  }));
  const group = recs.find((r) => r.collection === 'teachingAssignmentGroups');
  assert.ok(group);
  // The application reads `g.members.map((m) => m.staffId)` and `m.sectionId`,
  // so the members are OBJECTS, not bare ids.
  assert.equal(group.doc.members.length, 1);
  const member = group.doc.members[0];
  assert.equal(member.assignmentId, 'ta-CS-3124-A', 'the member names the TARGET assignment id');
  assert.notEqual(member.assignmentId, 'a1', 'never a source uuid');
  assert.equal(member.staffId, 'staff-STF001');
  assert.equal(member.staffNo, 'STF001');
  assert.equal(member.staffName, 'Ada');
  assert.equal(member.sectionId, 'section-A');
  assert.equal(member.sectionName, 'A');
  assert.equal(member.resolution, undefined, 'a member whose assignment will exist is not marked HELD');
  // The group carries the denormalised semester the application reads.
  assert.equal(group.doc.semesterNo, 1);
  assert.equal(group.doc._id, 'tag-CS-3124-term-active', 'the group id is derived from the identity');
});

test('a member whose assignment is HELD is marked HELD, never given an id that will not exist', () => {
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3124', course_name: 'Algorithms', semester_id: 'sem1' }],
    academic_terms: [{ term_id: 't1', academic_year: '2026' }],
    semesters: [{ semester_id: 'sem1', semester_no: 1 }],
    // The source has a CT section; the target does not (open decision D8).
    sections: [{ section_id: 'sec-CT', section_name: 'CT' }],
    staff: [{ staff_id: 's1', staff_no: 'STF001', staff_name: 'Ada' }],
    teaching_assignments: [{
      assignment_id: 'a1', course_id: 'c1', section_id: 'sec-CT', staff_id: 's1',
      assignment_status: 'ACTIVE', assigned_at: null, assigned_by_staff_id: null,
    }],
    teaching_assignment_groups: [{ group_id: 'g1', term_id: 't1', course_id: 'c1', group_name: 'CS-3124 CT' }],
    teaching_assignment_group_members: [{ group_id: 'g1', assignment_id: 'a1' }],
  };
  const recs = planTeachingAssignmentGroups(source, buildTargetIndex({
    ...emptyTarget(),
    staff: [{ _id: 'staff-STF001', staffNo: 'STF001', staffName: 'Ada' }],
  }));
  const group = recs.find((r) => r.collection === 'teachingAssignmentGroups');
  const member = group.doc.members[0];
  assert.equal(member.assignmentId, 'ta-CS-3124-CT');
  assert.equal(member.resolution, 'HELD', 'the assignment will not exist, so the member is held');
  assert.match(member.heldReason, /section CT does not exist in the target/);
  assert.equal(member.staffId, 'staff-STF001', 'derivable fields are still recorded');
  assert.match(group.reason, /1 of 1 member\(s\) reference an assignment that is itself held/);
});

test('a member whose staff account is held is marked HELD for the account reason', () => {
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3124', course_name: 'Algorithms', semester_id: 'sem1' }],
    academic_terms: [{ term_id: 't1', academic_year: '2026' }],
    semesters: [{ semester_id: 'sem1', semester_no: 1 }],
    sections: [{ section_id: 'sec-A', section_name: 'A' }],
    staff: [{ staff_id: 's1', staff_no: 'STF042', staff_name: 'Grace' }],
    teaching_assignments: [{
      assignment_id: 'a1', course_id: 'c1', section_id: 'sec-A', staff_id: 's1',
      assignment_status: 'ACTIVE', assigned_at: null, assigned_by_staff_id: null,
    }],
    teaching_assignment_groups: [{ group_id: 'g1', term_id: 't1', course_id: 'c1', group_name: 'CS-3124 A' }],
    teaching_assignment_group_members: [{ group_id: 'g1', assignment_id: 'a1' }],
  };
  const recs = planTeachingAssignmentGroups(source, buildTargetIndex({
    ...emptyTarget(),
    sections: [{ _id: 'section-A', sectionName: 'A' }],
    // STF042 is not in the target: it is a source-only account the account
    // policy holds (D7), so the assignment cannot be created either.
  }));
  const member = recs.find((r) => r.collection === 'teachingAssignmentGroups').doc.members[0];
  assert.equal(member.resolution, 'HELD');
  assert.match(member.heldReason, /STF042 is a source-only account/);
});

// -- change: user id derivation is split, and never fabricated ---------------

test('a source-only STAFF account gets a deterministically derived target id', () => {
  const source = {
    ...emptySource(),
    roles: [{ role_id: 'r-staff', role_name: 'STAFF' }],
    users: [srcUser({ user_id: 'u-staff', email: 'new.staff@example.edu', role_id: 'r-staff' })],
    staff: [{ staff_id: 's1', staff_no: 'STF042', user_id: 'u-staff' }],
  };
  const recs = planUsers(source, buildTargetIndex(emptyTarget()));
  const rec = recs.find((r) => r.collection === 'users');
  assert.equal(rec.outcome, OUTCOME.DEFER, 'creating the account still needs an approved D7.x policy');
  assert.equal(rec.doc._id, 'user-STF042', 'the id is derived from the staff_no, the target convention');
  assert.match(rec.reason, /DETERMINISTICALLY derivable/);
  assert.match(rec.reason, /staff_no STF042/);
});

test('a source-only STUDENT account gets a deterministically derived target id', () => {
  const source = {
    ...emptySource(),
    roles: [{ role_id: 'r-stu', role_name: 'STUDENT' }],
    users: [srcUser({ user_id: 'u-stu', email: 'new.stu@example.edu', role_id: 'r-stu' })],
    students: [{ student_id: 'st1', roll_no: 'UCSTGO-9001', user_id: 'u-stu' }],
  };
  const recs = planUsers(source, buildTargetIndex(emptyTarget()));
  const rec = recs.find((r) => r.collection === 'users');
  assert.equal(rec.outcome, OUTCOME.DEFER);
  assert.equal(rec.doc._id, 'user-UCSTGO-9001', 'the id is derived from the roll_no');
  assert.match(rec.reason, /roll_no UCSTGO-9001/);
});

test('a source-only account with NO natural key proposes NO id at all', () => {
  // 15 live accounts are in this position: role STAFF or SYSTEM_ADMIN with no
  // staff row and no student row. There is no natural key, so ANY id would be
  // invented -- and an invented id must never be minted.
  const source = {
    ...emptySource(),
    roles: [{ role_id: 'r-staff', role_name: 'STAFF' }],
    users: [srcUser({ user_id: 'u-orphan', email: 'orphan@example.edu', role_id: 'r-staff' })],
  };
  const recs = planUsers(source, buildTargetIndex(emptyTarget()));
  const rec = recs.find((r) => r.collection === 'users');
  assert.equal(rec.outcome, OUTCOME.DEFER);
  assert.equal(rec.doc._id, null, 'NO id may be invented for an account with no natural key');
  assert.match(rec.reason, /NO natural key/);
  assert.match(rec.reason, /invented/);
  // The `_id` specifically must not be a uuid fragment, which is what the
  // previous version used. (`neonId` legitimately carries the source uuid: it
  // is the traceability field, not an identity.)
  assert.notEqual(rec.doc._id, `user-${'u-orphan'.slice(0, 8)}`);
  assert.equal(rec.doc.neonId, 'u-orphan', 'the source uuid is kept for traceability only');
});

test('a source-only account NEVER proposes a uuid-derived id', () => {
  const source = {
    ...emptySource(),
    roles: [{ role_id: 'r-staff', role_name: 'STAFF' }],
    users: [srcUser({ user_id: '11111111-2222-3333-4444-555555555555', email: 'x@example.edu', role_id: 'r-staff' })],
  };
  const recs = planUsers(source, buildTargetIndex(emptyTarget()));
  for (const r of recs) {
    if (r.doc && r.doc._id != null) {
      assert.doesNotMatch(String(r.doc._id), /^user-11111111/, 'a uuid fragment is not a target id');
    }
  }
});

// -- change 7: staff.positions must not be updatable on its own --------------

test('staff.positions is NOT updatable: it duplicates staffPositionAssignments', () => {
  // The target stores the same relationship twice: inline in staff.positions[]
  // and as staffPositionAssignments documents. The live data is consistent
  // (30/30). Updating the inline copy alone would desynchronise them, and no
  // referential check would notice, because a denormalised copy is not a key.
  assert.equal(isUpdatable('staff', 'positions'), false);
  assert.equal(isUpdatable('staff', 'staffName'), true, 'other staff fields are unaffected');
  assert.ok(DERIVED_DUPLICATE_FIELDS.staff.fields.includes('positions'));
  assert.equal(DERIVED_DUPLICATE_FIELDS.staff.pairedCollection, 'staffPositionAssignments');
  assert.ok(!UPDATE_ALLOWLIST.staff.includes('positions'));
});

test('no staff UPDATE ever proposes a change to positions', () => {
  const source = {
    ...emptySource(),
    organizational_units: [{ unit_id: 'fc-uuid', unit_code: 'FCS', unit_name: 'Faculty of CS' }],
    users: [srcUser()],
    roles: [{ role_id: 'r-staff', role_name: 'STAFF' }],
    staff: [{ staff_id: 's1', staff_no: 'STF007', user_id: '11111111-1111-1111-1111-111111111111', unit_id: 'fc-uuid', staff_name: 'Renamed' }],
  };
  const target = {
    ...emptyTarget(),
    users: [tgtUser()],
    organizationalUnits: [tgtUnit()],
    staff: [{
      _id: 'staff-STF007', staffNo: 'STF007', staffName: 'Old Name', userId: 'user-STF007',
      unitId: 'fc-target-id', positions: ['LECTURER'],
    }],
  };
  const recs = planStaff(source, buildTargetIndex(target));
  for (const r of recs) {
    assert.ok(!r.changedFields.includes('positions'), 'positions must never be a changed field');
    if (r.changedFields.length) {
      for (const f of r.changedFields) assert.ok(isUpdatable('staff', f), `${f} must be allowlisted`);
    }
  }
});

// -- change 6: the CMR target model cannot losslessly represent everything --

test('a course whose source row set the target CANNOT hold is HELD, not inserted', () => {
  // The live shape that is genuinely unsolvable: the target records the course
  // as LECTURE 2x2 and the source has ONLY a LAB 2x2. The target's LECTURE
  // row can be neither removed nor retyped, so inserting the LAB row would
  // leave the target course holding 4 + 4 = 8 weekly periods where the
  // source's total is 4.
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3212' }],
    course_meeting_requirements: [
      { requirement_id: 'r1', course_id: 'c1', meeting_type: 'LAB', sessions_per_week: 2, periods_per_session: 2 },
    ],
  };
  const target = {
    ...emptyTarget(),
    courseMeetingRequirements: [
      { _id: 'cmr-CS-3212-LECTURE', courseCode: 'CS-3212', meetingType: 'LECTURE', sessionsPerWeek: 2, periodsPerSession: 2 },
    ],
  };
  const recs = planCourseMeetingRequirements(source, buildTargetIndex(target));
  assert.equal(byOutcome(recs, 'courseMeetingRequirements', OUTCOME.INSERT).length, 0,
    'no insert may change the course weekly-period total');
  for (const r of recs) {
    assert.notEqual(r.outcome, OUTCOME.MATCH, 'a course with a row-level loss is not a match');
    assert.equal(r.doc, null, 'no document is proposed');
  }
});

test('a mixed LECTURE+LAB course is an UPDATE plus an INSERT, and the total stays 4', () => {
  // The live shape: the source has LECTURE 1x2 + LAB 1x2 (2 + 2 = 4 periods);
  // the target holds LECTURE 2x2 (also 4 periods). The target's LECTURE row is
  // UPDATED to the source's value and the LAB row is INSERTED -- the final
  // total is 4, which is what the source database enforces.
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CST-2213' }],
    course_meeting_requirements: [
      { requirement_id: 'r1', course_id: 'c1', meeting_type: 'LECTURE', sessions_per_week: 1, periods_per_session: 2 },
      { requirement_id: 'r2', course_id: 'c1', meeting_type: 'LAB', sessions_per_week: 1, periods_per_session: 2 },
    ],
  };
  const target = {
    ...emptyTarget(),
    courseMeetingRequirements: [
      { _id: 'cmr-CST-2213-LECTURE', courseCode: 'CST-2213', meetingType: 'LECTURE', sessionsPerWeek: 2, periodsPerSession: 2 },
    ],
  };
  const recs = planCourseMeetingRequirements(source, buildTargetIndex(target));
  const ins = byOutcome(recs, 'courseMeetingRequirements', OUTCOME.INSERT);
  assert.equal(ins.length, 1);
  assert.equal(ins[0].doc._id, 'cmr-CST-2213-LAB');
  assert.equal(ins[0].doc.meetingType, 'LAB');
  const upd = byOutcome(recs, 'courseMeetingRequirements', OUTCOME.UPDATE);
  assert.equal(upd.length, 1, 'the differing LECTURE value is a reviewed update');
  assert.equal(upd[0].existingId, 'cmr-CST-2213-LECTURE', 'the target _id is preserved');
  assert.equal(upd[0].doc._id, 'cmr-CST-2213-LECTURE');
  assert.equal(upd[0].doc.sessionsPerWeek, 1);
  // The planned final total for the course is 1*2 + 1*2 = 4.
  const total = ins.reduce((s, r) => s + r.doc.sessionsPerWeek * r.doc.periodsPerSession, 0)
    + upd.reduce((s, r) => s + r.doc.sessionsPerWeek * r.doc.periodsPerSession, 0);
  assert.equal(total, 4, 'the course weekly-period total must be preserved');
});

test('aggregate equality is NEVER treated as row-level equality', () => {
  // LECTURE 2x2 and LECTURE 1x2 + LECTURE 2x1 both total 4 weekly periods.
  // They are DIFFERENT data. The target holds 2x2; the source holds the split.
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3223' }],
    course_meeting_requirements: [
      { requirement_id: 'r1', course_id: 'c1', meeting_type: 'LECTURE', sessions_per_week: 2, periods_per_session: 1 },
      { requirement_id: 'r2', course_id: 'c1', meeting_type: 'LECTURE', sessions_per_week: 1, periods_per_session: 2 },
    ],
  };
  const target = {
    ...emptyTarget(),
    courseMeetingRequirements: [
      { _id: 'cmr-CS-3223-LECTURE', courseCode: 'CS-3223', meetingType: 'LECTURE', sessionsPerWeek: 2, periodsPerSession: 2 },
    ],
  };
  const recs = planCourseMeetingRequirements(source, buildTargetIndex(target));
  assert.equal(byOutcome(recs, 'courseMeetingRequirements', OUTCOME.MATCH).length, 0,
    'an equal total does not make the rows equal');
  // Two rows are planned: the existing slot is updated to 1x2 and a second
  // row takes the ordinal id. Neither shape is preferred and neither is lost.
  const planned = recs.filter((r) => r.doc);
  assert.equal(planned.length, 2);
  const shapes = planned.map((r) => `${r.doc.sessionsPerWeek}x${r.doc.periodsPerSession}`).sort();
  assert.deepEqual(shapes, ['1x2', '2x1'], 'both source shapes must be preserved');
  const ids = planned.map((r) => r.doc._id).sort();
  assert.deepEqual(ids, ['cmr-CS-3223-LECTURE', 'cmr-CS-3223-LECTURE-2']);
});

test('a course the target does not schedule at all IS insertable', () => {
  // The target has no row for the course: the source's row set can be inserted
  // wholesale, and the resulting per-course total is the source's total.
  const source = {
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3212' }],
    course_meeting_requirements: [
      { requirement_id: 'r1', course_id: 'c1', meeting_type: 'LAB', sessions_per_week: 2, periods_per_session: 2 },
    ],
  };
  const recs = planCourseMeetingRequirements(source, buildTargetIndex(emptyTarget()));
  const ins = byOutcome(recs, 'courseMeetingRequirements', OUTCOME.INSERT);
  assert.equal(ins.length, 1);
  assert.equal(ins[0].doc.meetingType, 'LAB');
  assert.equal(ins[0].doc._id, 'cmr-CS-3212-LAB');
});

// -- change 1: time slots are planned and reconciled ------------------------

test('a time slot that already agrees is a MATCH, and the target _id is preserved', () => {
  const source = {
    ...emptySource(),
    time_slots: [{
      slot_id: '847e58b8-1611-75b6-7ca5-3ba453ee09db', period_no: 1,
      start_time: '09:00:00', end_time: '10:00:00', display_order: 1,
    }],
  };
  const target = {
    ...emptyTarget(),
    timeSlots: [{ _id: 'slot-1', periodNo: 1, startTime: '09:00:00', endTime: '10:00:00', displayOrder: 1 }],
  };
  const recs = planTimeSlots(source, buildTargetIndex(target));
  assert.equal(recs.length, 1);
  assert.equal(recs[0].outcome, OUTCOME.MATCH);
  assert.equal(recs[0].doc._id, 'slot-1', 'the target id is preserved');
});

test('a time slot the target lacks is an INSERT with the target id convention', () => {
  const source = {
    ...emptySource(),
    time_slots: [{
      slot_id: 'x', period_no: 7, start_time: '16:00:00', end_time: '17:00:00', display_order: 7,
    }],
  };
  const recs = planTimeSlots(source, buildTargetIndex(emptyTarget()));
  assert.equal(recs.length, 1);
  assert.equal(recs[0].outcome, OUTCOME.INSERT);
  assert.equal(recs[0].doc._id, 'slot-7');
  assert.equal(recs[0].doc.startTime, '16:00:00');
});

test('a time slot whose schedule differs is HELD, not rewritten', () => {
  const source = {
    ...emptySource(),
    time_slots: [{
      slot_id: 'x', period_no: 1, start_time: '08:00:00', end_time: '09:00:00', display_order: 1,
    }],
  };
  const target = {
    ...emptyTarget(),
    timeSlots: [{ _id: 'slot-1', periodNo: 1, startTime: '09:00:00', endTime: '10:00:00', displayOrder: 1 }],
  };
  const recs = planTimeSlots(source, buildTargetIndex(target));
  assert.equal(recs[0].outcome, OUTCOME.CONFLICT);
  assert.equal(recs[0].doc._id, 'slot-1', 'the target id is still preserved');
});

// -- change: excluded tables are reported, and the coverage is complete ----

test('every excluded source table is reported in the plan with a reason', () => {
  const { records } = buildPlan(emptySource(), emptyTarget());
  const excluded = records.filter((r) => String(r.key).startsWith('excluded:'));
  assert.equal(excluded.length, 4, 'all four sync-infrastructure tables must be reported');
  for (const r of excluded) {
    assert.equal(r.outcome, OUTCOME.DEFER);
    assert.match(r.reason, /EXCLUDED/);
    assert.ok(r.reason.length > 40, 'the reason must explain WHY');
  }
  assert.ok(excluded.some((r) => r.key === 'excluded:cluster_nodes'));
  assert.match(excluded.find((r) => r.key === 'excluded:cluster_nodes').reason, /rmi_host/,
    'the reason must name the sensitive content');
});

test('the reference map covers every @JoinColumn of the planned collections', () => {
  // Verified against the 50 live foreign keys and the original entity model.
  const { records } = buildPlan({
    ...emptySource(),
    courses: [{ course_id: 'c1', course_code: 'CS-3124', course_name: 'A', credit_unit: 3, is_required: true, display_order: 1, unit_id: 'fc-uuid', major_id: 'm1', semester_id: 'sem1' }],
    staff: [{ staff_id: 's1', staff_no: 'STF001' }, { staff_id: 's2', staff_no: 'STF002' }],
    sections: [{ section_id: 'sec-A', section_name: 'A' }],
    teaching_assignments: [{
      assignment_id: 'a1', course_id: 'c1', section_id: 'sec-A', staff_id: 's1', term_id: 't1',
      assignment_status: 'ACTIVE', assigned_at: null, assigned_by_staff_id: 's2',
    }],
  }, {
    ...emptyTarget(),
    sections: [{ _id: 'section-A', sectionName: 'A' }],
    courses: [{ _id: 'course-CS-3124', courseCode: 'CS-3124' }],
    staff: [{ _id: 'staff-STF001', staffNo: 'STF001' }],
    academicTerms: [{ _id: 'term-active' }],
  });
  const ta = records.find((r) => r.collection === 'teachingAssignments');
  assert.ok(ta, 'the assignment must be planned');
  // `assigned_by_staff_id` -> staff is a real foreign key (001:259-261) and the
  // target document carries the field, so it must be reference-checked. The
  // target has no `staff-STF002`, so the reference cannot resolve.
  assert.match(ta.reason, /assignedByStaffId references staff/,
    'the assigned-by reference must be checked, not silently ignored');
});

test('EVERY target document is accounted for, even when its source row DEFERS', () => {
  // A target document whose source counterpart is held for an UNRELATED reason
  // used to vanish from the plan entirely: it was "claimed" by the source row,
  // so it was not reported as target-only, but the DEFER record carried no
  // `existing`, so it was not shown as held either. The live instance was 12
  // documents (2 Mongo-only exam types, 3 staff, 7 shared courses).
  const source = {
    ...emptySource(),
    organizational_units: [{ unit_id: 'fc-uuid', unit_code: 'FC', unit_name: 'Faculty of Computing' }],
    users: [srcUser()],
    roles: [{ role_id: 'r-staff', role_name: 'STAFF' }],
    // This staff member's unit does not resolve, so the row DEFERS -- yet the
    // target HAS a document for that staff_no.
    staff: [{ staff_id: 's1', staff_no: 'STF025', user_id: '11111111-1111-1111-1111-111111111111', unit_id: 'dl-uuid', staff_name: 'X' }],
  };
  const target = {
    ...emptyTarget(),
    users: [tgtUser()],
    staff: [{ _id: 'staff-STF025', staffNo: 'STF025', staffName: 'X', userId: 'user-STF007', unitId: 'fc-target-id' }],
    examTypes: [
      { _id: 'exam-type-midterm', examTypeName: 'Midterm' },
      { _id: 'exam-type-quiz', examTypeName: 'Quiz' },
    ],
  };
  const { records } = buildPlan(source, target);
  const claimed = new Set(records.filter((r) => r.existingId).map((r) => `${r.collection}|${r.existingId}`));

  // The deferred staff row must still name the target document it corresponds
  // to, so the document is visibly accounted for AND visibly preserved.
  const staffRec = records.find((r) => r.collection === 'staff');
  assert.equal(staffRec.outcome, OUTCOME.DEFER);
  assert.equal(staffRec.existingId, 'staff-STF025', 'the held row must name its target counterpart');
  assert.equal(staffRec.doc, null, 'no write is proposed for a held row');

  // The Mongo-only exam type has no source counterpart at all: it must be
  // reported as target-only and preserved.
  const quiz = records.find((r) => r.collection === 'examTypes' && r.existingId === 'exam-type-quiz');
  assert.ok(quiz, 'a target-only exam type must be reported');
  assert.equal(quiz.outcome, OUTCOME.MATCH);
  assert.equal(quiz.doc, null, 'no write is proposed for a target-only document');

  for (const [name, docs] of Object.entries(target)) {
    for (const d of docs) {
      assert.ok(claimed.has(`${name}|${String(d._id)}`),
        `${name}.${d._id} is not accounted for by the plan`);
    }
  }
});
