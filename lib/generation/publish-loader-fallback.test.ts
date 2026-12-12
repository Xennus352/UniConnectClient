// PHASE_2G118 — publish-loader assignment fallback tests (isolated databases).
//
// Mirrors the documented exam-term rule shared with loadSolverInput:
// when the requested term has no applicable (non-cancelled) teaching
// assignments, assignments and groups are loaded from the SAME academicYear's
// base term (the term with assignments, non-exam preferred). The generation's
// termId itself is never rewritten; students are never fallen back either.
//
// Run: node --experimental-transform-types lib/generation/publish-loader-fallback.test.ts
import { MongoClient, type Db } from 'mongodb';
import { loadPublishContext } from './publish-loader.ts';
import { validatePublish } from './publish-validation.ts';
import { computeResultHash } from './result-hash.ts';

const URI = process.env.MONGODB_URI ?? 'mongodb://uniconnect:uniconnect@localhost:27017/?authSource=admin';
const suffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const DB_NAME = `uniconnect_phase2g118_test_publoader_${suffix}`;

type DocumentWithStringId = { _id: string } & Record<string, unknown>;

let passes = 0;
let failures = 0;
const assert = (cond: boolean, msg: string) => {
  if (cond) passes += 1;
  else {
    failures += 1;
    console.error(`FAIL: ${msg}`);
  }
};

const client = new MongoClient(URI, { maxPoolSize: 5, serverSelectionTimeoutMS: 8000 });
await client.connect();
const db: Db = client.db(DB_NAME);

const now = new Date();
await db.collection<DocumentWithStringId>('academicTerms').insertMany([
  { _id: 'term-base-2026', academicYear: 2026, startDate: '2025-09-01', endDate: '2026-08-31', status: 'ACTIVE', examTypeId: null },
  { _id: 'term-exam-2026', academicYear: 2026, startDate: '2026-11-01', endDate: '2027-10-31', status: 'ACTIVE', examTypeId: 'exam-type-midterm' },
  { _id: 'term-exam-9999', academicYear: 9999, startDate: '9999-11-01', endDate: '10000-10-31', status: 'ACTIVE', examTypeId: 'exam-type-midterm' },
  { _id: 'term-own-2026', academicYear: 2026, startDate: '2026-11-01', endDate: '2027-10-31', status: 'ACTIVE', examTypeId: 'exam-type-midterm' },
  { _id: 'term-cancel-2026', academicYear: 2026, startDate: '2026-11-01', endDate: '2027-10-31', status: 'ACTIVE', examTypeId: 'exam-type-midterm' },
]);
await db.collection<DocumentWithStringId>('teachingAssignments').insertMany([
  { _id: 'asg-1', termId: 'term-base-2026', courseId: 'course-1', staffId: 'staff-1', sectionId: 'section-A', assignmentStatus: 'ACTIVE' },
  { _id: 'asg-2', termId: 'term-base-2026', courseId: 'course-2', staffId: 'staff-1', sectionId: 'section-A', assignmentStatus: 'ACTIVE' },
  { _id: 'asg-old-cancelled', termId: 'term-cancel-2026', courseId: 'course-old', staffId: 'staff-1', sectionId: 'section-A', assignmentStatus: 'CANCELLED' },
  { _id: 'asg-own', termId: 'term-own-2026', courseId: 'course-own', staffId: 'staff-own', sectionId: 'section-A', assignmentStatus: 'ACTIVE' },
]);
await db.collection<DocumentWithStringId>('teachingAssignmentGroups').insertMany([
  { _id: 'grp-1', termId: 'term-base-2026', courseId: 'course-3', members: ['asg-1', 'asg-2'] },
]);
await db.collection<DocumentWithStringId>('courses').insertMany([
  { _id: 'course-1', courseCode: 'C-1', courseName: 'Course One', semesterId: 'semester-1', semesterNo: 1, unitId: 'unit-1', unitName: 'Unit', isRequired: true, majorCode: null },
  { _id: 'course-2', courseCode: 'C-2', courseName: 'Course Two', semesterId: 'semester-1', semesterNo: 1, unitId: 'unit-1', unitName: 'Unit', isRequired: true, majorCode: null },
  { _id: 'course-3', courseCode: 'C-3', courseName: 'Combined', semesterId: 'semester-1', semesterNo: 1, unitId: 'unit-1', unitName: 'Unit', isRequired: true, majorCode: null },
  { _id: 'course-own', courseCode: 'C-OWN', courseName: 'Own Course', semesterId: 'semester-1', semesterNo: 1, unitId: 'unit-1', unitName: 'Unit', isRequired: true, majorCode: null },
]);
await db.collection<DocumentWithStringId>('staff').insertMany([
  { _id: 'staff-1', staffName: 'Lecturer One', unitId: 'unit-1', unitName: 'Unit' },
  { _id: 'staff-own', staffName: 'Lecturer Own', unitId: 'unit-1', unitName: 'Unit' },
]);
await db.collection<DocumentWithStringId>('sections').insertMany([{ _id: 'section-A', sectionName: 'A' }]);
await db.collection<DocumentWithStringId>('timeSlots').insertMany([
  { _id: 'slot-1', periodNo: 1, startTime: '09:00', endTime: '10:00', displayOrder: 1 },
  { _id: 'slot-2', periodNo: 2, startTime: '10:00', endTime: '11:00', displayOrder: 2 },
]);
await db.collection<DocumentWithStringId>('courseMeetingRequirements').insertMany([
  { _id: 'cmr-1', courseId: 'course-1', meetingType: 'LECTURE', periodsPerSession: 2, sessionsPerWeek: 1 },
  { _id: 'cmr-3', courseId: 'course-3', meetingType: 'LECTURE', periodsPerSession: 2, sessionsPerWeek: 1 },
]);
await db.collection<DocumentWithStringId>('majors').insertOne({ _id: 'major-cs', majorCode: 'CS', majorName: 'Computer Science' });

const mkRow = (generationId: string, attemptId: string) => ({
  _id: `${generationId}:${attemptId}:00000`,
  generationId,
  generationAttemptId: attemptId,
  teachingAssignmentId: null,
  teachingGroupId: 'grp-1',
  dayOfWeek: 1,
  startSlotId: 'slot-1',
  endSlotId: 'slot-2',
  startPeriodNo: 1,
  endPeriodNo: 2,
  scheduleStatus: 'PENDING',
  scheduleType: 'COURSE',
  meetingType: 'LECTURE',
  courseCode: 'C-3',
  courseName: 'Combined',
  sectionName: 'A',
  sectionIds: ['section-A'],
  staffIds: ['staff-1'],
  staffName: 'Lecturer One',
  semesterId: 'semester-1',
  semesterNo: 1,
  termId: 'placeholder',
  capacityStatus: 'UNKNOWN',
});

const mkGeneration = (id: string, termId: string) => {
  const attemptId = `att-${id}`;
  const row = { ...mkRow(id, attemptId), termId };
  return { id, attemptId, row };
};

const seed = async (id: string, termId: string, hashRows = true) => {
  const { id: gid, attemptId } = mkGeneration(id, termId);
  const row = { ...mkRow(gid, attemptId), termId };
  const resultHash = hashRows ? computeResultHash([row]) : 'deadbeef';
  const genDoc = {
    _id: gid,
    termId,
    generatedByStaffId: 'user-tester',
    generatedByRole: 'admin',
    status: 'COMPLETED',
    startedAt: now,
    publishedAt: null,
    finishedAt: now,
    createdAt: now,
    failureReport: null,
    scope: { 'semester-1': ['section-A'] },
    generationAttemptId: attemptId,
    persistenceStatus: 'COMPLETED',
    expectedScheduleCount: 1,
    persistedScheduleCount: 1,
    integrityVersion: 1,
    resultHash,
    jobState: 'COMPLETED',
  };
  await db.collection<DocumentWithStringId>('generationSessions').insertOne(genDoc);
  await db.collection<DocumentWithStringId>('classSchedules').insertOne(row);
  return { genDoc, row, attemptId };
};

// ---------------------------------------------------------------------------
// 1+2. Exam term with zero assignments: SAME academicYear base term is used.
// ---------------------------------------------------------------------------
{
  const { genDoc } = await seed('gen-fallback', 'term-exam-2026');
  const context = await loadPublishContext(db, genDoc as never);
  assert(context.generation.termId === 'term-exam-2026', 'generation termId is NEVER rewritten to the base term');
  assert(context.assignments.length === 2, `fallback loads base-term assignments (got ${context.assignments.length})`);
  assert(context.assignments.some((a) => a._id === 'asg-1') && context.assignments.some((a) => a._id === 'asg-2'), 'both base-term assignments are present');
  const group = context.groups.get('grp-1');
  assert(!!group && group.members.length === 2, 'fallback loads combined groups with members resolved');
  const result = validatePublish(context);
  const codes = result.issues.map((i) => i.code);
  assert(!codes.includes('UNKNOWN_ASSIGNMENT'), 'no UNKNOWN_ASSIGNMENT when the same-academicYear base term exists');
  assert(!codes.includes('UNKNOWN_GROUP'), 'no UNKNOWN_GROUP when the same-academicYear base term exists');
  assert(result.issues.every((i) => i.severity !== 'error'), `no publish validation errors on the fallback context (issues: ${JSON.stringify(result.issues)})`);
}

// ---------------------------------------------------------------------------
// 3. No same-academicYear base term exists → NO silent fallback.
// ---------------------------------------------------------------------------
{
  const { genDoc } = await seed('gen-none', 'term-exam-9999');
  await db.collection<DocumentWithStringId>('classSchedules').insertOne({
    _id: 'gen-none:att-gen-none:00001',
    generationId: 'gen-none',
    generationAttemptId: 'att-gen-none',
    teachingAssignmentId: 'asg-does-not-exist',
    teachingGroupId: null,
    dayOfWeek: 2,
    startSlotId: 'slot-1',
    endSlotId: 'slot-2',
    startPeriodNo: 1,
    endPeriodNo: 2,
    scheduleStatus: 'PENDING',
    scheduleType: 'COURSE',
    meetingType: 'LECTURE',
    courseCode: 'C-2',
    courseName: 'Course Two',
    sectionName: 'A',
    sectionIds: ['section-A'],
    staffIds: ['staff-1'],
    staffName: 'Lecturer One',
    semesterId: 'semester-1',
    semesterNo: 1,
    termId: 'term-exam-9999',
    capacityStatus: 'UNKNOWN',
  });
  const context = await loadPublishContext(db, genDoc as never);
  assert(context.assignments.length === 0, 'mismatched academicYear must NOT fall back to a different year');
  assert(context.groups.size === 0, 'no groups loaded when no same-year base term exists');
  const result = validatePublish(context);
  const codes = result.issues.map((i) => i.code);
  assert(codes.includes('UNKNOWN_ASSIGNMENT'), 'unresolvable assignment produces UNKNOWN_ASSIGNMENT (fails loudly)');
  assert(codes.includes('UNKNOWN_GROUP'), 'unresolvable combined group produces UNKNOWN_GROUP (fails loudly)');
  assert(result.ok === false, 'publish refuses when nothing can be resolved');
}

// ---------------------------------------------------------------------------
// 4. A term with its own assignments keeps them (base term NOT used).
// ---------------------------------------------------------------------------
{
  const { genDoc } = await seed('gen-own', 'term-own-2026');
  const context = await loadPublishContext(db, genDoc as never);
  assert(context.assignments.length === 1 && context.assignments[0]._id === 'asg-own', 'requested term with own assignments keeps them (base term not consulted)');
}

// ---------------------------------------------------------------------------
// 5. A term whose only assignment is CANCELLED: applicable count is zero,
//    so the SAME academicYear fallback engages (solver parity).
// ---------------------------------------------------------------------------
{
  const { genDoc } = await seed('gen-cancel', 'term-cancel-2026');
  const context = await loadPublishContext(db, genDoc as never);
  assert(context.assignments.length === 2, `cancelled-only assignments trigger the fallback (got ${context.assignments.length})`);
  assert(context.assignments.every((a) => a.assignmentStatus !== 'CANCELLED'), 'cancelled assignments never enter the publish context');
}

// ---------------------------------------------------------------------------
await db.dropDatabase();
await client.close();
console.log(`\npublish-loader-fallback: ${passes} passed, ${failures} failed`);
process.exitCode = failures === 0 ? 0 : 1;
