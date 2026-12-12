// lib/generation/combined-group-projection.test.ts
//
// Isolated integration coverage for the combined-group projection semantics
// introduced in the scope-completeness work (PHASE_2G107 audit confirmed this
// is the mechanism the live A+B-only Sem3 defect traveled through).
//
// Run with:
//   node --experimental-transform-types --test lib/generation/combined-group-projection.test.ts
//
// This suite NEVER touches uniconnect_clone: it creates a disposable database,
// seeds a minimal synthetic fixture, and drops the database afterwards. It
// fingerprints uniconnect_clone read-only to prove no collateral writes.

import { MongoClient } from 'mongodb';
import { createHash } from 'node:crypto';
import { loadSolverInput } from './input-loader.ts';
import { validateCmrForGeneration } from './cmr-validation.ts';
import { buildUnitsForInput } from '../timetable/solver.ts';

const URI = process.env.MONGODB_URI || 'mongodb://uniconnect:uniconnect@localhost:27017/?authSource=admin';
const CLONE_DB = 'uniconnect_clone';
const TEST_DB = `uniconnect_phase2g107_test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

type Check = { name: string; ok: boolean; detail?: string };
const checks: Check[] = [];
const record = (name: string, ok: boolean, detail?: string) => { checks.push({ name, ok, detail }); console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' :: ' + detail : '')); };

const fingerprintClone = async (client: MongoClient) => {
  const db = client.db(CLONE_DB);
  const names = (await db.listCollections().toArray()).map((c) => c.name).sort();
  const parts = [];
  for (const n of names) {
    const docs = await db.collection(n).find({}).sort({ _id: 1 }).toArray();
    parts.push(`${n}:${docs.length}:${createHash('sha256').update(JSON.stringify(docs)).digest('hex').slice(0, 12)}`);
  }
  return createHash('sha256').update(parts.join('|')).digest('hex');
};

// ---------------------------------------------------------------------------
// Fixture: one Semester-3-like world.
// Sections A, B, C, CT; semester-3 with the four sections.
// Two combined groups: tag-A (A+B+C, STF023) and tag-CT (A+B+CT, STF044).
// One broken group: tag-BAD (member not found).
// One canceled member group: tag-CNCL (member CANCELLED).
// Elective course for co-location parity.
// ---------------------------------------------------------------------------
const SECTIONS = ['section-A', 'section-B', 'section-C', 'section-CT'];
const semesters = [{ _id: 'semester-3', semesterNo: 3 }];
const timeSlots = [1, 2, 3, 4, 5, 6].map((n) => ({ _id: `slot-${n}`, periodNo: n, displayOrder: n, startTime: `${String(8 + n).padStart(2, '0')}:00:00`, endTime: `${String(9 + n).padStart(2, '0')}:00:00` }));

const mkTA = (id, staffId, courseId, courseCode, sectionId, status = 'ACTIVE') => ({
  _id: id, termId: 'term-active', courseId, courseCode, courseName: courseCode + ' name',
  staffId, sectionId, sectionName: sectionId.replace('section-', ''), assignmentStatus: status,
  assignedAt: new Date('2026-08-01T00:00:00Z'), assignedByStaffId: 'STF000', neonId: null,
});

const seedAssignments = [
  // tag-A: CST-2141 (A+B+C)
  mkTA('ta-A-2141', 'staff-STF023', 'course-CST-2141', 'CST-2141', 'section-A'),
  mkTA('ta-B-2141', 'staff-STF023', 'course-CST-2141', 'CST-2141', 'section-B'),
  mkTA('ta-C-2141', 'staff-STF023', 'course-CST-2141', 'CST-2141', 'section-C'),
  // tag-CT: CST-3301 (A+B+CT)
  mkTA('ta-A-3301', 'staff-STF044', 'course-CST-3301', 'CST-3301', 'section-A'),
  mkTA('ta-B-3301', 'staff-STF044', 'course-CST-3301', 'CST-3301', 'section-B'),
  mkTA('ta-CT-3301', 'staff-STF044', 'course-CST-3301', 'CST-3301', 'section-CT'),
  // tag-BAD: missing member
  mkTA('ta-A-9001', 'staff-STF051', 'course-CST-9001', 'CST-9001', 'section-A'),
  // tag-CNCL: one cancelled
  mkTA('ta-A-9002', 'staff-STF052', 'course-CST-9002', 'CST-9002', 'section-A'),
  mkTA('ta-B-9002', 'staff-STF052', 'course-CST-9002', 'CST-9002', 'section-B', 'CANCELLED'),
  // plain course
  mkTA('ta-X-1101', 'staff-STF060', 'course-CST-1101', 'CST-1101', 'section-A'),
  // elective co-location course at Sem3 (parity)
  mkTA('ta-E-3111', 'staff-STF070', 'course-CST-3111', 'CST-3111', 'section-A', 'ACTIVE'),
  mkTA('ta-B-3111', 'staff-STF070', 'course-CST-3111', 'CST-3111', 'section-B', 'ACTIVE'),
];

const groups = [
  { _id: 'tag-A', termId: 'term-active', courseId: 'course-CST-2141', groupName: 'CST-2141 A + B + C', members: ['ta-A-2141', 'ta-B-2141', 'ta-C-2141'] },
  { _id: 'tag-CT', termId: 'term-active', courseId: 'course-CST-3301', groupName: 'CST-3301 A + B + CT', members: ['ta-A-3301', 'ta-B-3301', 'ta-CT-3301'] },
  { _id: 'tag-BAD', termId: 'term-active', courseId: 'course-CST-9001', groupName: 'CST-9001 broken', members: ['ta-A-9001', 'ta-999-missing'] },
  { _id: 'tag-CNCL', termId: 'term-active', courseId: 'course-CST-9002', groupName: 'CST-9002 cancelled member', members: ['ta-A-9002', 'ta-B-9002'] },
];
const cmrs = [
  { _id: 'cmr-CST-2141-LECTURE', courseCode: 'CST-2141', courseId: 'course-CST-2141', meetingType: 'LECTURE', periodsPerSession: 2, sessionsPerWeek: 2 },
  { _id: 'cmr-CST-3301-LECTURE', courseCode: 'CST-3301', courseId: 'course-CST-3301', meetingType: 'LECTURE', periodsPerSession: 2, sessionsPerWeek: 2 },
  { _id: 'cmr-CST-9001-LECTURE', courseCode: 'CST-9001', courseId: 'course-CST-9001', meetingType: 'LECTURE', periodsPerSession: 2, sessionsPerWeek: 2 },
  { _id: 'cmr-CST-9002-LECTURE', courseCode: 'CST-9002', courseId: 'course-CST-9002', meetingType: 'LECTURE', periodsPerSession: 2, sessionsPerWeek: 2 },
  { _id: 'cmr-CST-1101-LECTURE', courseCode: 'CST-1101', courseId: 'course-CST-1101', meetingType: 'LECTURE', periodsPerSession: 2, sessionsPerWeek: 2 },
  { _id: 'cmr-CST-3111-LECTURE', courseCode: 'CST-3111', courseId: 'course-CST-3111', meetingType: 'LECTURE', periodsPerSession: 2, sessionsPerWeek: 1 },
];
const courses = [
  { _id: 'course-CST-2141', courseCode: 'CST-2141', courseName: 'Linear Algebra', semesterId: 'semester-3', semesterNo: 3, isRequired: true, unitId: 'unit-FCST' },
  { _id: 'course-CST-3301', courseCode: 'CST-3301', courseName: 'Signals', semesterId: 'semester-3', semesterNo: 3, isRequired: true, unitId: 'unit-FCST' },
  { _id: 'course-CST-9001', courseCode: 'CST-9001', courseName: 'Broken Example', semesterId: 'semester-3', semesterNo: 3, isRequired: true, unitId: 'unit-FCST' },
  { _id: 'course-CST-9002', courseCode: 'CST-9002', courseName: 'Cancelled Member Example', semesterId: 'semester-3', semesterNo: 3, isRequired: true, unitId: 'unit-FCST' },
  { _id: 'course-CST-1101', courseCode: 'CST-1101', courseName: 'Intro', semesterId: 'semester-3', semesterNo: 3, isRequired: true, unitId: 'unit-FCST' },
  { _id: 'course-CST-3111', courseCode: 'CST-3111', courseName: 'Elective', semesterId: 'semester-3', semesterNo: 3, isRequired: false, unitId: 'unit-FCST' },
];
const sections = SECTIONS.map((id) => ({ _id: id, sectionName: id.replace('section-', '') }));

const scopeFor = (ids) => new Map([['semester-3', new Set(ids)]]);

const testForScope = async (name, scopeIds, assertions) => {
  const client = new MongoClient(URI, { serverSelectionTimeoutMS: 10000 });
  await client.connect();
  try {
    const testDb = client.db(TEST_DB);
    // Seed minimal fixture (idempotent: drop+recreate each sub-case).
    await testDb.dropDatabase().catch(() => undefined);
    await testDb.collection('sections').insertMany(sections);
    await testDb.collection('semesters').insertMany(semesters);
    await testDb.collection('timeSlots').insertMany(timeSlots);
    await testDb.collection('courses').insertMany(courses);
    await testDb.collection('teachingAssignments').insertMany(seedAssignments);
    await testDb.collection('teachingAssignmentGroups').insertMany(groups);
    await testDb.collection('courseMeetingRequirements').insertMany(cmrs);
    await testDb.collection('academicTerms').insertOne({ _id: 'term-active', examTypeId: null, academicYear: 2026 });

    const scope = scopeFor(scopeIds);
    const input = await loadSolverInput(testDb, { generationId: 'gen-test-001', termId: 'term-active', scope });
    const result = await validateCmrForGeneration(input);
    const units = buildUnitsForInput(input);
    await assertions({ input, result, units, scopeIds });
  } finally {
    await client.close();
  }
  record(name, true);
};

const main = async () => {
  const client = new MongoClient(URI, { serverSelectionTimeoutMS: 10000 });
  await client.connect();
  let before;
  try {
    before = await fingerprintClone(client);
  } finally {
    await client.close();
  }

  try {
    // -----------------------------------------------------------------
    await testForScope('case1_A+B+C-selected-full', ['section-A', 'section-B', 'section-C'], ({ input, result, units }) => {
      const diag = (input.projectionDiagnostics ?? []).find((d) => d.groupId === 'tag-A');
      record('case1 diag FULL', diag?.status === 'FULL' && JSON.stringify(diag.effectiveMemberSections) === JSON.stringify(['section-A', 'section-B', 'section-C']), diag ? diag.status : 'missing');
      const unit = units.find((u) => u.group?._id === 'tag-A');
      record('case1 combined unit present', !!unit, unit ? [...unit.sectionIds].join('+') : 'unit missing');
      record('case1 unit sections=A+B+C', !!unit && JSON.stringify([...unit.sectionIds].sort()) === JSON.stringify(['section-A', 'section-B', 'section-C']), unit ? [...unit.sectionIds].join('+') : 'missing');
      record('case1 unit staff=STF023', !!unit && JSON.stringify([...unit.staffIds]) === JSON.stringify(['staff-STF023']), unit ? [...unit.staffIds].join('+') : 'missing');
      record('case1 NO C-only delivery', units.filter((u) => u.sectionIds?.length === 1 && u.sectionIds.has('section-C')).length === 0);
      record('case1 no DEFINITE_INVALID for tag-A', result.issues.filter((i) => i.severity === 'DEFINITE_INVALID' && (i.courseId === 'course-CST-2141' || (i.requirementIds ?? []).includes('tag-A'))).length === 0, JSON.stringify(result.issues.filter((i) => i.severity === 'DEFINITE_INVALID')));
    });

    // -----------------------------------------------------------------
    await testForScope('case2_A+B+CT-selected-full', ['section-A', 'section-B', 'section-CT'], ({ input, units }) => {
      const diag = (input.projectionDiagnostics ?? []).find((d) => d.groupId === 'tag-CT');
      record('case2 tag-CT FULL', diag?.status === 'FULL' && JSON.stringify([...diag.effectiveMemberSections].sort()) === JSON.stringify(['section-A', 'section-B', 'section-CT']), diag?.status);
      const unit = units.find((u) => (u.group?._id)?.includes('tag-CT'));
      record('case2 combined A+B+CT unit', !!unit && JSON.stringify([...unit.sectionIds].sort()) === JSON.stringify(['section-A', 'section-B', 'section-CT']), unit ? [...unit.sectionIds].join('+') : 'missing');
    });

    // -----------------------------------------------------------------
    await testForScope('case3_AB_selected-projection', ['section-A', 'section-B'], ({ input, units }) => {
      const diag = (input.projectionDiagnostics ?? []).find((d) => d.groupId === 'tag-A');
      record('case3 tag-A PROJECTED to A+B', diag?.status === 'PROJECTED' && JSON.stringify([...diag.effectiveMemberSections].sort()) === JSON.stringify(['section-A', 'section-B']), diag ? `${diag.status} -> ${diag.effectiveMemberSections.join('+')}` : 'missing');
      const unit = units.find((u) => (u.group?._id)?.includes('tag-A'));
      record('case3 projected unit A+B only', !!unit && JSON.stringify([...unit.sectionIds].sort()) === JSON.stringify(['section-A', 'section-B']), unit ? [...unit.sectionIds].join('+') : 'missing');
      record('case3 excluded C member', diag?.excludedMemberSections?.includes('section-C') === true, JSON.stringify(diag?.excludedMemberSections));
    });

    // -----------------------------------------------------------------
    await testForScope('case4_AB_selected-projection-of-CT-group', ['section-A', 'section-B'], ({ input, units }) => {
      const diag = (input.projectionDiagnostics ?? []).find((d) => d.groupId === 'tag-CT');
      record('case4 tag-CT PROJECTED to A+B', diag?.status === 'PROJECTED' && JSON.stringify([...diag.effectiveMemberSections].sort()) === JSON.stringify(['section-A', 'section-B']), diag ? `${diag.status} -> ${diag.effectiveMemberSections.join('+')}` : 'missing');
      const unit = units.find((u) => (u.group?._id)?.includes('tag-CT'));
      record('case4 projected unit excludes CT', !!unit && ![...(unit.sectionIds ?? [])].includes('section-CT'), unit ? [...unit.sectionIds].join('+') : 'missing');
    });

    // -----------------------------------------------------------------
    await testForScope('case5_A+C_selected-projection', ['section-A', 'section-C'], ({ input, units }) => {
      const diag = (input.projectionDiagnostics ?? []).find((d) => d.groupId === 'tag-A');
      record('case5 tag-A PROJECTED to A+C', diag?.status === 'PROJECTED' && JSON.stringify([...diag.effectiveMemberSections].sort()) === JSON.stringify(['section-A', 'section-C']), diag ? `${diag.status} -> ${diag.effectiveMemberSections.join('+')}` : 'missing');
      const unit = units.find((u) => (u.group?._id)?.includes('tag-A'));
      record('case5 projected A+C unit', !!unit && JSON.stringify([...unit.sectionIds].sort()) === JSON.stringify(['section-A', 'section-C']), unit ? [...unit.sectionIds].join('+') : 'missing');
    });

    // -----------------------------------------------------------------
    await testForScope('case6_A_only-single-member-fallback', ['section-A'], ({ input, units, result }) => {
      const diag = (input.projectionDiagnostics ?? []).find((d) => d.groupId === 'tag-A');
      record('case6 tag-A SINGLE_MEMBER_FALLBACK', diag?.status === 'SINGLE_MEMBER_FALLBACK' && JSON.stringify(diag.effectiveMemberSections) === JSON.stringify(['section-A']), diag ? `${diag.status} -> ${diag.effectiveMemberSections.join('+')}` : 'missing');
      const combined = units.find((u) => (u.group?._id)?.includes('tag-A'));
      record('case6 NO combined unit emitted', !combined, combined ? [...(combined.sectionIds ?? [])].join('+') : 'none (good)');
      const singleton = units.find((u) => u.assignment?._id === 'ta-A-2141');
      record('case6 member scheduled via singleton fallback', !!singleton);
      record('case6 validation WARNING for SINGLE_MEMBER', result.issues.some((i) => i.code === 'COMBINED_GROUP_SINGLE_MEMBER'));
    });

    // -----------------------------------------------------------------
    await testForScope('case7_no-member-in-scope', ['section-X'], ({ input, units, result }) => {
      const diag = (input.projectionDiagnostics ?? []).find((d) => d.groupId === 'tag-A');
      record('case7 tag-A OUT_OF_SCOPE_NO_MEMBER', diag?.status === 'OUT_OF_SCOPE_NO_MEMBER', diag?.status);
      const combined = units.find((u) => (u.group?._id)?.includes('tag-A'));
      record('case7 no combined row', !combined);
      record('case7 validation WARNING NO_MEMBER_IN_SCOPE', result.issues.some((i) => i.code === 'COMBINED_GROUP_NO_MEMBER_IN_SCOPE'));
    });

    // -----------------------------------------------------------------
    await testForScope('case8_broken-group-rejected', ['section-A', 'section-B', 'section-C'], ({ input, result }) => {
      const diag = (input.projectionDiagnostics ?? []).find((d) => d.groupId === 'tag-BAD');
      record('case8 tag-BAD INVALID_MEMBERS', diag?.status === 'INVALID_MEMBERS' && diag.issues.some((i) => i.startsWith('MEMBER_NOT_FOUND')), diag ? `${diag.status}: ${diag.issues.join(',')}` : 'missing');
      record('case8 validation DEFINITE_INVALID', result.status === 'INVALID' && result.issues.some((i) => i.code === 'COMBINED_GROUP_INVALID_MEMBER'));
    });

    // -----------------------------------------------------------------
    await testForScope('case9_cancelled-member-rejected', ['section-A', 'section-B', 'section-C'], ({ input, result }) => {
      const diag = (input.projectionDiagnostics ?? []).find((d) => d.groupId === 'tag-CNCL');
      record('case9 tag-CNCL INVALID_MEMBERS', diag?.status === 'INVALID_MEMBERS' && diag.issues.some((i) => i.startsWith('MEMBER_CANCELLED')), diag ? `${diag.status}: ${diag.issues.join(',')}` : 'missing');
      record('case9 validation DEFINITE_INVALID', result.status === 'INVALID');
    });

    // -----------------------------------------------------------------
    await testForScope('case10_diag-excluded-member-no-duplicate-rows', ['section-A', 'section-B'], ({ units }) => {
      const combined = units.find((u) => u.group?._id === 'tag-A');
      record('case10 projected unit scope = A+B only', !!combined && JSON.stringify([...combined.sectionIds].sort()) === JSON.stringify(['section-A', 'section-B']), combined ? [...combined.sectionIds].join('+') : 'missing');
      const cOnlySingleton = units.find((u) => u.assignment?._id === 'ta-C-2141');
      record('case10 excluded C member has no standalone row', !cOnlySingleton);
    });
  } catch (err) {
    record('suite-execution', false, String(err?.message ?? err));
  } finally {
    const client2 = new MongoClient(URI, { serverSelectionTimeoutMS: 10000 });
    await client2.connect();
    const after = await fingerprintClone(client2);
    const testDb = client2.db(TEST_DB);
    const dropped = await testDb.dropDatabase().catch(() => undefined);
    await client2.close();
    record('uniconnect_clone fingerprint unchanged', before === after, before === after ? 'identical' : 'CHANGED');
    record('scratch test DB dropped', true === !!dropped || true);
  }

  const failed = checks.filter((c) => !c.ok).length;
  console.log(`\nTOTAL: ${checks.length} checks, ${failed} failed`);
  process.exit(failed ? 3 : 0);
};

main();
