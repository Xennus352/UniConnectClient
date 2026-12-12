// lib/generation/publish-term-scope.test.ts
//
// Term-scoped publishing contract (workstream 5).
//
// The contract under test:
//   â€¢ EXACTLY ONE timetable is PUBLISHED per exact academic term.
//   â€¢ Publishing a Final exam timetable demotes the previously published
//     Midterm timetable of the SAME term. This is a normal transition, not an
//     error.
//   â€¢ Different terms keep independent published timetables.
//   â€¢ The term identity is the exact academic term id. Semester parity and the
//     exam type (Midterm/Final) are NEVER used as the term identity.
//   â€¢ Concurrent publishes for the same term are serialised and never produce
//     two published timetables.
//
// Safety contract (mirrors mongo-integration.test.ts):
//   â€¢ the test database MUST match uniconnect_phase2g3[2346]_test_*
//   â€¢ the production/clone databases are never written
//
// Run with:
//   node --experimental-transform-types --env-file=.env.local lib/generation/publish-term-scope.test.ts

import { MongoClient, type Db } from 'mongodb';
import { assertIsolatedGenerationDbName, isIsolatedGenerationDbName } from './indexes.ts';
import { publishGeneration } from './publish-service.ts';
import { computeResultHash } from './result-hash.ts';
import type { AttemptScopedScheduleRow, GenerationDoc } from './worker.ts';
import type { CourseMeetingRequirementRef, SectionRef, StaffRef, TimeSlotRef } from '../timetable/solver.ts';

let passes = 0;
let failures = 0;

function assert(cond: boolean, msg: string): void {
  if (cond) passes++;
  else {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
}

function assertEqual(actual: unknown, expected: unknown, msg: string): void {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${msg} (actual=${JSON.stringify(actual)}, expected=${JSON.stringify(expected)})`,
  );
}

const URI =
  process.env.MONGODB_URI ||
  'mongodb://uniconnect:uniconnect@localhost:27017/?authSource=admin';
const TEST_DB = `uniconnect_phase2g32_test_${Date.now().toString(36)}_${Math.random()
  .toString(36)
  .slice(2, 8)}`;

type DocumentWithStringId = import('mongodb').Document & { _id: string };

function now(): Date {
  return new Date();
}

function generationDoc(overrides: Partial<GenerationDoc> = {}): GenerationDoc {
  return {
    _id: `g-${Math.random().toString(36).slice(2, 10)}`,
    termId: 'term-A',
    generatedByStaffId: 'staff-1',
    generatedByRole: 'hod',
    status: 'PENDING',
    generationAttemptId: null,
    leaseExpiresAt: null,
    createdAt: now(),
    scope: null,
    scopeJson: null,
    ...overrides,
  };
}

function scheduleRow(
  generationId: string,
  attemptId: string,
  id: string,
  termId: string,
  courseId: string,
  period = 1,
): AttemptScopedScheduleRow {
  const assignmentSuffix = courseId === 'course-1' ? '1' : '2';
  return {
    _id: id,
    generationId,
    generationAttemptId: attemptId,
    termId,
    teachingAssignmentId: `ta-${termId}-${assignmentSuffix}`,
    teachingGroupId: null,
    dayOfWeek: 1,
    startSlotId: `slot-${period}`,
    endSlotId: `slot-${period}`,
    startPeriodNo: period,
    endPeriodNo: period,
    scheduleStatus: 'PENDING',
    scheduleType: 'COURSE',
    meetingType: 'LECTURE',
    courseCode: courseId === 'course-1' ? 'CS-401' : 'CS-402',
    courseName: 'Test Course',
    staffName: 'Daw Lecturer',
    staffIds: ['staff-1'],
    sectionName: 'A',
    sectionIds: ['section-A'],
    semesterId: courseId === 'course-1' ? 'semester-4' : 'semester-3',
    semesterNo: courseId === 'course-1' ? 4 : 3,
    createdAt: now(),
  };
}

/**
 * Seed the shared, term-independent reference data. Called once.
 */
async function seedReferenceFixture(db: Db): Promise<void> {
  const course = {
    _id: 'course-1',
    courseCode: 'CS-401',
    courseName: 'Software Engineering',
    semesterId: 'semester-4',
    semesterNo: 4,
    unitId: 'unit-cs',
    unitName: 'CS',
    isRequired: true,
    majorCode: 'CS',
  };
  // A second course in a different semester, used to prove that the exact
  // term (not the semester parity) defines the publishing slot.
  const course2 = {
    _id: 'course-2',
    courseCode: 'CS-402',
    courseName: 'Algorithms',
    semesterId: 'semester-3',
    semesterNo: 3,
    unitId: 'unit-cs',
    unitName: 'CS',
    isRequired: true,
    majorCode: 'CS',
  };
  const staff: StaffRef & { _id: string } = {
    _id: 'staff-1',
    staffName: 'Daw Lecturer',
    unitId: 'unit-cs',
    unitName: 'CS',
  };
  const section: SectionRef & { _id: string } = { _id: 'section-A', sectionName: 'A' };
  const slot: TimeSlotRef & { _id: string } = {
    _id: 'slot-1',
    periodNo: 1,
    startTime: '09:00',
    endTime: '09:50',
    displayOrder: 1,
  };
  const requirement: CourseMeetingRequirementRef & { _id: string } = {
    _id: 'cmr-1',
    courseId: course._id,
    meetingType: 'LECTURE',
    sessionsPerWeek: 1,
    periodsPerSession: 1,
  };
  const requirement2: CourseMeetingRequirementRef & { _id: string } = {
    _id: 'cmr-2',
    courseId: course2._id,
    meetingType: 'LECTURE',
    sessionsPerWeek: 1,
    periodsPerSession: 1,
  };

  await Promise.all([
    db.collection<DocumentWithStringId>('courses').insertOne(course),
    db.collection<DocumentWithStringId>('courses').insertOne(course2),
    db.collection<DocumentWithStringId>('staff').insertOne(staff),
    db.collection<DocumentWithStringId>('sections').insertOne(section),
    db.collection<DocumentWithStringId>('timeSlots').insertOne(slot),
    db.collection<DocumentWithStringId>('courseMeetingRequirements').insertOne(requirement),
    db.collection<DocumentWithStringId>('courseMeetingRequirements').insertOne(requirement2),
    db.collection<DocumentWithStringId>('majors').insertOne({
      _id: 'major-CS',
      majorCode: 'CS',
      majorName: 'Computer Science',
    }),
  ]);
}

/**
 * Seed the term-scoped data (assignments + student). Called once per term.
 */
async function seedTermFixture(db: Db, termId: string): Promise<void> {
  await Promise.all([
    db.collection<DocumentWithStringId>('teachingAssignments').insertOne({
      _id: `ta-${termId}-1`,
      termId,
      courseId: 'course-1',
      staffId: 'staff-1',
      sectionId: 'section-A',
      assignmentStatus: 'ACTIVE',
    }),
    db.collection<DocumentWithStringId>('teachingAssignments').insertOne({
      _id: `ta-${termId}-2`,
      termId,
      courseId: 'course-2',
      staffId: 'staff-1',
      sectionId: 'section-A',
      assignmentStatus: 'ACTIVE',
    }),
    db.collection<DocumentWithStringId>('students').insertOne({
      _id: `student-${termId}`,
      termId,
      sectionId: 'section-A',
      sectionName: 'A',
      majorCode: 'CS',
      majorId: 'major-CS',
    }),
  ]);
}

/** Create a publishable COMPLETED draft with one confirmed-ready row. */
async function createDraft(
  db: Db,
  params: {
    id: string;
    termId: string;
    attemptId: string;
    rowId: string;
    courseId?: string;
    scope?: Record<string, string[]>;
  },
): Promise<GenerationDoc> {
  const courseId = params.courseId ?? 'course-1';
  const row = scheduleRow(
    params.id,
    params.attemptId,
    params.rowId,
    params.termId,
    courseId,
  );
  await db.collection<AttemptScopedScheduleRow>('classSchedules').insertOne(row);
  const doc = generationDoc({
    _id: params.id,
    termId: params.termId,
    status: 'COMPLETED',
    generationAttemptId: params.attemptId,
    persistenceStatus: 'COMPLETED',
    expectedScheduleCount: 1,
    persistedScheduleCount: 1,
    resultHash: computeResultHash([row]),
    scope: params.scope ?? { 'semester-4': ['section-A'] },
  });
  await db.collection<GenerationDoc>('generationSessions').insertOne(doc);
  return doc;
}

async function publishedCount(db: Db, termId: string): Promise<number> {
  return db.collection<GenerationDoc>('generationSessions').countDocuments({
    termId,
    status: 'PUBLISHED',
  });
}

async function statusOf(db: Db, id: string): Promise<string | undefined> {
  const doc = await db.collection<GenerationDoc>('generationSessions').findOne({ _id: id });
  return doc?.status;
}

// ---------------------------------------------------------------------------
// W5-1: publishing the Final demotes the published Midterm of the same term
// ---------------------------------------------------------------------------

async function finalDemotesMidterm(db: Db): Promise<void> {
  const termId = 'term-final-over-midterm';
  await seedTermFixture(db, termId);

  // The Midterm draft (semester parity is irrelevant, only the term matters).
  const midtermId = 'g-midterm';
  await createDraft(db, {
    id: midtermId,
    termId,
    attemptId: 'attempt-midterm',
    rowId: 'row-midterm',
  });
  const midterm = await publishGeneration(db, {
    generationId: midtermId,
    actor: { role: 'hod', staffId: 'staff-1' },
  });
  assertEqual(midterm.ok, true, 'W5-1 the Midterm draft publishes');
  assertEqual(await publishedCount(db, termId), 1, 'W5-1 exactly one timetable is published');

  // The Final draft of the SAME term.
  const finalId = 'g-final';
  await createDraft(db, {
    id: finalId,
    termId,
    attemptId: 'attempt-final',
    rowId: 'row-final',
  });
  const final = await publishGeneration(db, {
    generationId: finalId,
    actor: { role: 'hod', staffId: 'staff-1' },
  });

  assertEqual(final.ok, true, 'W5-1 publishing the Final is not an error');
  if (final.ok) {
    assertEqual(final.demotedGenerations, 1, 'W5-1 the Midterm draft was demoted');
  }
  assertEqual(await statusOf(db, midtermId), 'COMPLETED', 'W5-1 the Midterm is demoted');
  assertEqual(await statusOf(db, finalId), 'PUBLISHED', 'W5-1 the Final is published');
  assertEqual(
    await publishedCount(db, termId),
    1,
    'W5-1 exactly one timetable stays published in the term',
  );
}

// ---------------------------------------------------------------------------
// W5-2: the reverse order (Midterm published after Final) also demotes
// ---------------------------------------------------------------------------

async function midtermDemotesFinal(db: Db): Promise<void> {
  const termId = 'term-midterm-over-final';
  await seedTermFixture(db, termId);

  const finalId = 'g-final-2';
  await createDraft(db, {
    id: finalId,
    termId,
    attemptId: 'attempt-final-2',
    rowId: 'row-final-2',
  });
  const final = await publishGeneration(db, {
    generationId: finalId,
    actor: { role: 'hod', staffId: 'staff-1' },
  });
  assertEqual(final.ok, true, 'W5-2 the Final draft publishes');

  const midtermId = 'g-midterm-2';
  await createDraft(db, {
    id: midtermId,
    termId,
    attemptId: 'attempt-midterm-2',
    rowId: 'row-midterm-2',
  });
  const midterm = await publishGeneration(db, {
    generationId: midtermId,
    actor: { role: 'hod', staffId: 'staff-1' },
  });

  assertEqual(midterm.ok, true, 'W5-2 publishing the Midterm afterwards is not an error');
  assertEqual(await statusOf(db, finalId), 'COMPLETED', 'W5-2 the Final is demoted');
  assertEqual(await statusOf(db, midtermId), 'PUBLISHED', 'W5-2 the Midterm is published');
  assertEqual(
    await publishedCount(db, termId),
    1,
    'W5-2 exactly one timetable stays published in the term',
  );
}

// ---------------------------------------------------------------------------
// W5-3: different terms keep independent published timetables
// ---------------------------------------------------------------------------

async function differentTermsAreIndependent(db: Db): Promise<void> {
  const termA = 'term-independent-A';
  const termB = 'term-independent-B';
  await seedTermFixture(db, termA);
  await seedTermFixture(db, termB);

  const genA = 'g-term-a';
  await createDraft(db, {
    id: genA,
    termId: termA,
    attemptId: 'attempt-a',
    rowId: 'row-a',
  });
  const genB = 'g-term-b';
  await createDraft(db, {
    id: genB,
    termId: termB,
    attemptId: 'attempt-b',
    rowId: 'row-b',
  });

  const publishA = await publishGeneration(db, {
    generationId: genA,
    actor: { role: 'hod', staffId: 'staff-1' },
  });
  const publishB = await publishGeneration(db, {
    generationId: genB,
    actor: { role: 'hod', staffId: 'staff-1' },
  });

  assertEqual(publishA.ok, true, 'W5-3 the first term publishes');
  assertEqual(publishB.ok, true, 'W5-3 the second term publishes');
  assertEqual(await statusOf(db, genA), 'PUBLISHED', 'W5-3 term A stays published');
  assertEqual(await statusOf(db, genB), 'PUBLISHED', 'W5-3 term B stays published');
  assertEqual(await publishedCount(db, termA), 1, 'W5-3 term A has one published timetable');
  assertEqual(await publishedCount(db, termB), 1, 'W5-3 term B has one published timetable');
  if (publishB.ok) {
    assertEqual(
      publishB.demotedGenerations,
      0,
      'W5-3 publishing in another term never demotes another term',
    );
  }
}

// ---------------------------------------------------------------------------
// W5-4: concurrent publishes for the same term are serialised
// ---------------------------------------------------------------------------

async function concurrentPublishSameTerm(db: Db): Promise<void> {
  const termId = 'term-concurrent';
  await seedTermFixture(db, termId);

  const first = 'g-concurrent-1';
  const second = 'g-concurrent-2';
  await createDraft(db, {
    id: first,
    termId,
    attemptId: 'attempt-c1',
    rowId: 'row-c1',
  });
  await createDraft(db, {
    id: second,
    termId,
    attemptId: 'attempt-c2',
    rowId: 'row-c2',
  });

  const [a, b] = await Promise.all([
    publishGeneration(db, { generationId: first, actor: { role: 'hod', staffId: 'staff-1' } }),
    publishGeneration(db, { generationId: second, actor: { role: 'hod', staffId: 'staff-1' } }),
  ]);

  assert(a.ok !== b.ok, 'W5-4 exactly one of two concurrent publishes wins');
  assertEqual(
    await publishedCount(db, termId),
    1,
    'W5-4 concurrent publishes leave exactly one published timetable',
  );
  const loser = a.ok ? b : a;
  if (!loser.ok) {
    assert(
      loser.status === 'lock_unavailable' ||
        loser.status === 'conflict' ||
        loser.status === 'race_lost',
      `W5-4 the losing publish reports a concurrency status (got: ${loser.status})`,
    );
  }
}

// ---------------------------------------------------------------------------
// W5-5: a repeated publish keeps exactly one published timetable
// ---------------------------------------------------------------------------

async function repeatedPublishKeepsOnePublished(db: Db): Promise<void> {
  const termId = 'term-repeated';
  await seedTermFixture(db, termId);

  const gen = 'g-repeated';
  await createDraft(db, {
    id: gen,
    termId,
    attemptId: 'attempt-repeated',
    rowId: 'row-repeated',
  });

  for (let i = 0; i < 3; i++) {
    const result = await publishGeneration(db, {
      generationId: gen,
      actor: { role: 'hod', staffId: 'staff-1' },
    });
    assertEqual(result.ok, true, `W5-5 repeat publish ${i + 1} succeeds`);
  }
  assertEqual(
    await publishedCount(db, termId),
    1,
    'W5-5 repeated publishes still leave exactly one published timetable',
  );
}

// ---------------------------------------------------------------------------
// W5-6: the term identity is the exact term, not the exam type or parity
// ---------------------------------------------------------------------------

async function termIdentityIsExact(db: Db): Promise<void> {
  // Two drafts that cover DIFFERENT semesters (a Midterm-like scope over
  // semester 4 and a Final-like scope over semester 3) but share the exact
  // academic term are still the same publishing slot.
  const termId = 'term-identity';
  await seedTermFixture(db, termId);

  const midterm = 'g-identity-midterm';
  await createDraft(db, {
    id: midterm,
    termId,
    attemptId: 'attempt-identity-midterm',
    rowId: 'row-identity-midterm',
    courseId: 'course-1',
    scope: { 'semester-4': ['section-A'] },
  });
  const first = await publishGeneration(db, {
    generationId: midterm,
    actor: { role: 'hod', staffId: 'staff-1' },
  });
  assertEqual(first.ok, true, 'W5-6 the first draft of the term publishes');

  const final = 'g-identity-final';
  await createDraft(db, {
    id: final,
    termId,
    attemptId: 'attempt-identity-final',
    rowId: 'row-identity-final',
    courseId: 'course-2',
    scope: { 'semester-3': ['section-A'] },
  });
  const second = await publishGeneration(db, {
    generationId: final,
    actor: { role: 'hod', staffId: 'staff-1' },
  });

  assertEqual(second.ok, true, 'W5-6 the second draft of the same term publishes');
  if (!second.ok && second.issues) {
    console.error(
      'W5-6 issues: ' +
        JSON.stringify(second.issues.map((i) => ({ code: i.code, severity: i.severity, message: i.message }))),
    );
  }
  assertEqual(
    await publishedCount(db, termId),
    1,
    'W5-6 semester parity never splits the publishing slot',
  );
  assertEqual(
    await statusOf(db, midterm),
    'COMPLETED',
    'W5-6 the previously published draft of the same term is demoted',
  );
}

async function main(): Promise<void> {
  assert(isIsolatedGenerationDbName(TEST_DB), 'test database name is isolated');
  assert(TEST_DB !== 'uniconnect_clone', 'test database is not the clone');
  assert(TEST_DB !== 'uniconnect', 'test database is not production');
  assertIsolatedGenerationDbName(TEST_DB);

  const client = new MongoClient(URI, { serverSelectionTimeoutMS: 5_000 });
  await client.connect();
  const testDb = client.db(TEST_DB);

  try {
    console.log(`test db: ${TEST_DB}`);
    await seedReferenceFixture(testDb);
    await finalDemotesMidterm(testDb);
    await midtermDemotesFinal(testDb);
    await differentTermsAreIndependent(testDb);
    await concurrentPublishSameTerm(testDb);
    await repeatedPublishKeepsOnePublished(testDb);
    await termIdentityIsExact(testDb);
  } finally {
    await testDb.dropDatabase().catch(() => undefined);
    await client.close();
  }

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
