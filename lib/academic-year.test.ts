// ============================================================================
// lib/academic-year.test.ts
//
// Academic-year rollover tests against an isolated, throwaway Mongo database.
//
// Covers:
//   • the 1 Nov – 31 Oct academic-year boundary,
//   • dry-run (report only, no writes),
//   • adoption of the clone's legacy `term-active` base term,
//   • AY 2027 rollover: base-term creation, assignment copy, group copy with
//     member-id remapping, cancellation filtering and year-level statuses,
//   • idempotent rerun (no duplicate assignments/groups),
//   • a manually managed target term is never overwritten.
//
// Run: node --experimental-transform-types --env-file=.env.local lib/academic-year.test.ts
// ============================================================================
import { MongoClient, type Db } from 'mongodb';
import {
  baseTermId,
  formatAcademicYear,
  getAcademicYearEndDate,
  getAcademicYearFromDate,
  getAcademicYearStartDate,
  rolloverAcademicYear,
} from './academic-year.ts';

const URI =
  process.env.MONGODB_URI ?? 'mongodb://uniconnect:uniconnect@localhost:27017/?authSource=admin';
const suffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const DB_NAME = `uniconnect_academic_year_test_${suffix}`;

type Doc = { _id: string } & Record<string, unknown>;

let passes = 0;
let failures = 0;
const assert = (cond: boolean, msg: string) => {
  if (cond) passes += 1;
  else {
    failures += 1;
    console.error(`FAIL: ${msg}`);
  }
};

const localNoon = (year: number, month: number, day: number) =>
  new Date(year, month - 1, day, 12, 0, 0, 0);

// ---------------------------------------------------------------------------
// 1. Date-derived academic year (1 November – 31 October).
// ---------------------------------------------------------------------------
{
  assert(getAcademicYearFromDate(localNoon(2027, 10, 31)) === 2026, '31 Oct 2027 belongs to AY 2026');
  assert(getAcademicYearFromDate(localNoon(2027, 11, 1)) === 2027, '1 Nov 2027 starts AY 2027');
  assert(getAcademicYearFromDate(localNoon(2026, 10, 31)) === 2025, '31 Oct 2026 belongs to AY 2025');
  assert(getAcademicYearFromDate(localNoon(2026, 11, 1)) === 2026, '1 Nov 2026 starts AY 2026');
  assert(getAcademicYearStartDate(2027) === '2027-11-01', 'AY 2027 starts 2027-11-01');
  assert(getAcademicYearEndDate(2027) === '2028-10-31', 'AY 2027 ends 2028-10-31');
  assert(baseTermId(2027) === 'term-base-2027-2028', 'deterministic base term id for AY 2027');

  assert(formatAcademicYear(2026) === '2026-2027', 'numeric year renders as a range');
  assert(formatAcademicYear('2026-2027') === '2026-2027', 'range passthrough');
  assert(formatAcademicYear('2026–2027') === '2026-2027', 'en dash is normalised to a hyphen');
  assert(formatAcademicYear('AY 2026-2027') === '2026-2027', 'extra text is stripped');
  assert(formatAcademicYear(null) === '', 'null renders empty');
  assert(formatAcademicYear(undefined) === '', 'undefined renders empty');
}

// ---------------------------------------------------------------------------
// Seed: the clone's real topology (legacy `term-active` + exam terms), plus a
// prior-year base term that owns only a cancelled assignment.
// ---------------------------------------------------------------------------
const client = new MongoClient(URI, { maxPoolSize: 5, serverSelectionTimeoutMS: 8000 });
await client.connect();
const db: Db = client.db(DB_NAME);

const now = localNoon(2027, 11, 2);
const legacyAssignedAt = new Date('2026-08-01T00:00:00.000Z');

await db.collection<Doc>('academicTerms').insertMany([
  {
    _id: 'term-base-2025-2026',
    academicYear: 2025,
    startDate: '2025-11-01',
    endDate: '2026-10-31',
    status: 'ACTIVE',
    examTypeId: null,
  },
  {
    _id: 'term-active',
    academicYear: 2026,
    startDate: '2025-09-01',
    endDate: '2026-08-31',
    status: 'ACTIVE',
    examTypeId: null,
  },
  {
    _id: 'term-midterm-2026-2027',
    academicYear: 2026,
    startDate: '2026-11-01',
    endDate: '2027-10-31',
    status: 'ACTIVE',
    examTypeId: 'exam-type-midterm',
  },
  {
    _id: 'term-final-2026-2027',
    academicYear: 2026,
    startDate: '2026-11-01',
    endDate: '2027-10-31',
    status: 'ACTIVE',
    examTypeId: 'exam-type-final',
  },
  {
    _id: 'term-midterm-2027-2028',
    academicYear: 2027,
    startDate: '2027-11-01',
    endDate: '2028-10-31',
    status: 'ACTIVE',
    examTypeId: 'exam-type-midterm',
  },
  {
    _id: 'term-final-2027-2028',
    academicYear: 2027,
    startDate: '2027-11-01',
    endDate: '2028-10-31',
    status: 'ACTIVE',
    examTypeId: 'exam-type-final',
  },
]);

await db.collection<Doc>('teachingAssignments').insertMany([
  {
    _id: 'asg-1',
    termId: 'term-active',
    courseId: 'course-1',
    courseCode: 'C-1',
    courseName: 'Course One',
    staffId: 'staff-1',
    staffNo: 'STF001',
    sectionId: 'section-A',
    sectionName: 'A',
    assignmentStatus: 'ACTIVE',
    assignedAt: legacyAssignedAt,
    assignedByStaffId: 'staff-hod',
  },
  {
    _id: 'asg-2',
    termId: 'term-active',
    courseId: 'course-2',
    courseCode: 'C-2',
    courseName: 'Course Two',
    staffId: 'staff-2',
    staffNo: 'STF002',
    sectionId: 'section-B',
    sectionName: 'B',
    assignmentStatus: 'ACTIVE',
    assignedAt: legacyAssignedAt,
    assignedByStaffId: null,
  },
  {
    _id: 'asg-cancelled',
    termId: 'term-active',
    courseId: 'course-3',
    courseCode: 'C-3',
    courseName: 'Course Three',
    staffId: 'staff-1',
    staffNo: 'STF001',
    sectionId: 'section-C',
    sectionName: 'C',
    assignmentStatus: 'CANCELLED',
    assignedAt: legacyAssignedAt,
    assignedByStaffId: null,
  },
  {
    _id: 'asg-2025-cancelled',
    termId: 'term-base-2025-2026',
    courseId: 'course-old',
    courseCode: 'C-OLD',
    courseName: 'Old Course',
    staffId: 'staff-1',
    staffNo: 'STF001',
    sectionId: 'section-A',
    sectionName: 'A',
    assignmentStatus: 'CANCELLED',
    assignedAt: legacyAssignedAt,
    assignedByStaffId: null,
  },
]);

await db.collection<Doc>('teachingAssignmentGroups').insertMany([
  {
    _id: 'grp-1',
    termId: 'term-active',
    courseId: 'course-3',
    courseCode: 'C-3',
    courseName: 'Course Three',
    semesterNo: 1,
    groupName: 'C-3 A + B + C',
    groupId: 'grp-1-uuid',
    neonGroupId: 'grp-1-uuid',
    createdAt: legacyAssignedAt,
    members: ['asg-1', 'asg-2', 'asg-cancelled'],
  },
  {
    _id: 'grp-object',
    termId: 'term-active',
    courseId: 'course-1',
    courseCode: 'C-1',
    courseName: 'Course One',
    semesterNo: 1,
    groupName: 'C-1 A + B',
    createdAt: legacyAssignedAt,
    members: [
      { assignmentId: 'asg-1', sectionId: 'section-A', staffId: 'staff-1' },
      { assignmentId: 'asg-2', sectionId: 'section-B', staffId: 'staff-2' },
    ],
  },
  {
    _id: 'grp-cancelled-only',
    termId: 'term-active',
    courseId: 'course-3',
    courseCode: 'C-3',
    courseName: 'Course Three',
    semesterNo: 1,
    groupName: 'C-3 C only',
    createdAt: legacyAssignedAt,
    members: ['asg-cancelled'],
  },
]);

const termsById = async () =>
  new Map(
    (await db.collection<Doc>('academicTerms').find({}).toArray()).map((term) => [term._id, term]),
  );

// ---------------------------------------------------------------------------
// 2. Dry run: the full plan is reported but nothing is written.
// ---------------------------------------------------------------------------
{
  const report = await rolloverAcademicYear(db, now, { dryRun: true });
  assert(report.dryRun === true, 'dry run is flagged in the report');
  assert(report.targetAcademicYear === 2027, 'dry run targets AY 2027');
  assert(report.targetTermId === 'term-base-2027-2028', 'dry run plans the canonical AY 2027 base term');
  assert(report.baseTermCreated === true, 'dry run reports that the base term would be created');
  assert(report.sourceTermId === 'term-active', 'dry run picks term-active as the copy source');
  assert(report.assignmentsCopied === 2, `dry run counts the two non-cancelled assignments (got ${report.assignmentsCopied})`);
  assert(report.groupsCopied === 2, `dry run counts the two copyable groups (got ${report.groupsCopied})`);
  assert(report.groupsSkippedEmpty === 1, 'dry run skips the cancelled-only group');
  assert(report.statusChanges.length > 0, 'dry run reports the year-level status changes');

  const after = await termsById();
  assert(!after.has('term-base-2027-2028'), 'dry run does not create the base term');
  assert(after.get('term-active')?.startDate === '2025-09-01', 'dry run does not rewrite legacy term dates');
  assert(after.get('term-midterm-2027-2028')?.status === 'ACTIVE', 'dry run does not change statuses');
  assert((await db.collection<Doc>('teachingAssignments').countDocuments()) === 4, 'dry run does not copy assignments');
  assert((await db.collection<Doc>('teachingAssignmentGroups').countDocuments()) === 3, 'dry run does not copy groups');
}

// ---------------------------------------------------------------------------
// 3. AY 2026 rollover: adopt `term-active` instead of creating a duplicate.
// ---------------------------------------------------------------------------
{
  const report = await rolloverAcademicYear(db, localNoon(2026, 11, 17));
  assert(report.targetAcademicYear === 2026, 'adoption targets AY 2026');
  assert(report.targetTermId === 'term-active', 'existing term-active is adopted for AY 2026');
  assert(report.baseTermAdopted === true, 'adoption is reported');
  assert(report.baseTermCreated === false, 'no duplicate regular base term is created for AY 2026');
  assert(report.baseTermDatesUpdated === true, 'legacy term-active dates are corrected');
  assert(report.assignmentsCopied === 0, 'the adopted term keeps its own assignments');
  assert(report.sourceTermId === null, 'no earlier regular term owns active assignments');
  assert(report.notes.some((note) => note.includes('nothing to copy')), 'adoption notes that there is nothing to copy');

  const terms = await termsById();
  assert(terms.get('term-active')?.startDate === '2026-11-01', 'term-active now starts 2026-11-01');
  assert(terms.get('term-active')?.endDate === '2027-10-31', 'term-active now ends 2027-10-31');
  assert(terms.get('term-active')?.status === 'ACTIVE', 'AY 2026 base term stays ACTIVE');
  assert(terms.get('term-midterm-2026-2027')?.status === 'ACTIVE', 'AY 2026 midterm term is ACTIVE');
  assert(terms.get('term-midterm-2027-2028')?.status === 'UPCOMING', 'AY 2027 midterm term is UPCOMING');
  assert(terms.get('term-final-2027-2028')?.status === 'UPCOMING', 'AY 2027 final term is UPCOMING');
  assert(terms.get('term-base-2025-2026')?.status === 'INACTIVE', 'AY 2025 base term is INACTIVE');
  assert((await db.collection<Doc>('teachingAssignments').countDocuments({ termId: 'term-active' })) === 3, 'adoption never deletes or moves assignments');
}

// ---------------------------------------------------------------------------
// 4. AY 2027 rollover: create the base term and copy teaching data forward.
// ---------------------------------------------------------------------------
let copiedAssignmentIds = new Set<string>();
let copiedBySource = new Map<string, Doc>();
{
  const report = await rolloverAcademicYear(db, now);
  assert(report.targetAcademicYear === 2027, 'rollover targets AY 2027');
  assert(report.targetTermId === 'term-base-2027-2028', 'canonical AY 2027 base term is used');
  assert(report.baseTermCreated === true, 'AY 2027 base term is created');
  assert(report.sourceTermId === 'term-active', 'AY 2026 term-active is the copy source');
  assert(report.assignmentsCopied === 2, `two non-cancelled assignments are copied (got ${report.assignmentsCopied})`);
  assert(report.assignmentsAlreadyPresent === 0, 'nothing is pre-existing on the first run');
  assert(report.groupsCopied === 2, `two copyable groups are copied (got ${report.groupsCopied})`);
  assert(report.groupsSkippedEmpty === 1, 'the cancelled-only group is skipped');
  assert(report.statusChanges.some((c) => c.termId === 'term-base-2027-2028' && c.to === 'ACTIVE'), 'the new base term is promoted to ACTIVE');

  const terms = await termsById();
  const base = terms.get('term-base-2027-2028');
  assert(base?.status === 'ACTIVE', 'AY 2027 base term is ACTIVE');
  assert(base?.startDate === '2027-11-01' && base?.endDate === '2028-10-31', 'AY 2027 base term has the date-derived range');
  assert(terms.get('term-midterm-2027-2028')?.status === 'ACTIVE', 'AY 2027 midterm term is ACTIVE');
  assert(terms.get('term-final-2027-2028')?.status === 'ACTIVE', 'AY 2027 final term is ACTIVE');
  assert(terms.get('term-midterm-2028-2029')?.status === 'UPCOMING', 'AY 2028 midterm term is created UPCOMING');
  assert(terms.get('term-final-2028-2029')?.status === 'UPCOMING', 'AY 2028 final term is created UPCOMING');
  assert(terms.get('term-midterm-2028-2029')?.startDate === '2028-11-01', 'AY 2028 exam term has the date-derived range');
  assert(terms.get('term-base-2025-2026')?.status === 'INACTIVE', 'AY 2025 base term is INACTIVE');
  assert(terms.get('term-active')?.status === 'INACTIVE', 'AY 2026 base term is INACTIVE after rollover');
  assert(terms.get('term-midterm-2026-2027')?.status === 'INACTIVE', 'AY 2026 midterm term is INACTIVE after rollover');

  const copied = await db
    .collection<Doc>('teachingAssignments')
    .find({ termId: 'term-base-2027-2028' })
    .toArray();
  assert(copied.length === 2, 'exactly two assignments live on the AY 2027 base term');
  assert(copied.every((row) => row.assignmentStatus === 'ACTIVE'), 'copied rows preserve assignmentStatus');
  assert(copied.every((row) => row.termId === 'term-base-2027-2028'), 'copied rows are re-homed to the new term');
  assert(copied.every((row) => row.rolledFromTermId === 'term-active'), 'copied rows record the source term');
  assert(copied.every((row) => (row.assignedAt as Date).getTime() === now.getTime()), 'copied rows record the rollover time as assignedAt');
  assert(copied.every((row) => row.staffId && row.courseId && row.sectionId), 'copied rows keep course/staff/section links');

  copiedAssignmentIds = new Set(copied.map((row) => row._id));
  copiedBySource = new Map(copied.map((row) => [String(row.rolledFromAssignmentId), row]));
  assert(copiedBySource.has('asg-1') && copiedBySource.has('asg-2'), 'copies are matched to their source assignments');
  assert(!copiedBySource.has('asg-cancelled'), 'cancelled assignments are not copied');

  const sourceRows = await db
    .collection<Doc>('teachingAssignments')
    .find({ termId: 'term-active' })
    .toArray();
  assert(sourceRows.length === 3, 'the source term keeps all of its history');
  assert(sourceRows.every((row) => row.rolledFromAssignmentId === undefined), 'source rows are never mutated by the copy');

  const groups = await db
    .collection<Doc>('teachingAssignmentGroups')
    .find({ termId: 'term-base-2027-2028' })
    .toArray();
  assert(groups.length === 2, 'exactly two groups are copied');
  assert(groups.every((group) => group.rolledFromTermId === 'term-active'), 'copied groups record the source term');
  assert(!groups.some((group) => group.rolledFromGroupId === 'grp-cancelled-only'), 'the cancelled-only group is not copied');

  const stringGroup = groups.find((group) => group.rolledFromGroupId === 'grp-1');
  const stringMembers = (stringGroup?.members ?? []) as string[];
  assert(stringMembers.length === 2, 'cancelled members are dropped from the copied group');
  assert(stringMembers.every((id) => copiedAssignmentIds.has(id)), 'string members are remapped to copied assignment ids');
  assert(
    stringMembers.includes(String(copiedBySource.get('asg-1')?._id)) &&
      stringMembers.includes(String(copiedBySource.get('asg-2')?._id)),
    'both surviving members point at their own copy',
  );

  const objectGroup = groups.find((group) => group.rolledFromGroupId === 'grp-object');
  const objectMembers = (objectGroup?.members ?? []) as Array<Record<string, unknown>>;
  assert(objectMembers.length === 2, 'object-style members are copied');
  assert(
    objectMembers.every(
      (member) => typeof member.assignmentId === 'string' && copiedAssignmentIds.has(member.assignmentId),
    ),
    'object members are remapped to copied assignment ids',
  );
  assert(
    objectMembers.every((member) => member.sectionId === 'section-A' || member.sectionId === 'section-B'),
    'object member payloads are preserved',
  );

  assert((await db.collection<Doc>('teachingAssignments').countDocuments()) === 6, 'source history plus copies, nothing moved');
  assert((await db.collection<Doc>('teachingAssignmentGroups').countDocuments()) === 5, 'source groups plus copies, nothing moved');
}

// ---------------------------------------------------------------------------
// 5. Idempotent rerun: no duplicate assignments or groups.
// ---------------------------------------------------------------------------
{
  const report = await rolloverAcademicYear(db, now);
  assert(report.targetTermId === 'term-base-2027-2028', 'rerun resolves the same base term');
  assert(report.baseTermCreated === false, 'rerun does not recreate the base term');
  assert(report.assignmentsCopied === 0, 'rerun copies no assignments');
  assert(report.assignmentsAlreadyPresent === 2, 'rerun finds both earlier copies');
  assert(report.groupsCopied === 0, 'rerun copies no groups');
  assert(report.statusChanges.length === 0, 'rerun applies no status changes');
  assert((await db.collection<Doc>('teachingAssignments').countDocuments()) === 6, 'rerun keeps the assignment count stable');
  assert((await db.collection<Doc>('teachingAssignmentGroups').countDocuments()) === 5, 'rerun keeps the group count stable');
}

// ---------------------------------------------------------------------------
// 6. Manually managed target term is authoritative: never overwritten.
// ---------------------------------------------------------------------------
{
  await db.collection<Doc>('academicTerms').insertOne({
    _id: 'term-base-2028-2029',
    academicYear: 2028,
    startDate: '2028-11-01',
    endDate: '2029-10-31',
    status: 'UPCOMING',
    examTypeId: null,
  });
  await db.collection<Doc>('teachingAssignments').insertOne({
    _id: 'asg-manual-2028',
    termId: 'term-base-2028-2029',
    courseId: 'course-manual',
    courseCode: 'C-MANUAL',
    courseName: 'Manual Course',
    staffId: 'staff-manual',
    staffNo: 'STF999',
    sectionId: 'section-A',
    sectionName: 'A',
    assignmentStatus: 'ACTIVE',
    assignedAt: new Date('2028-10-20T00:00:00.000Z'),
    assignedByStaffId: null,
  });

  const report = await rolloverAcademicYear(db, localNoon(2028, 11, 2));
  assert(report.targetTermId === 'term-base-2028-2029', 'manual target term is resolved');
  assert(report.sourceTermId === 'term-base-2027-2028', 'the previous base term is still identified');
  assert(report.assignmentsCopied === 0, 'manual target term suppresses the copy');
  assert(report.groupsCopied === 0, 'manual target term suppresses the group copy');
  assert(report.notes.some((note) => note.includes('manually managed')), 'skip reason is reported');
  assert((await db.collection<Doc>('teachingAssignments').countDocuments({ termId: 'term-base-2028-2029' })) === 1, 'manual assignments are untouched');

  const terms = await termsById();
  assert(terms.get('term-base-2028-2029')?.status === 'ACTIVE', 'AY 2028 base term becomes ACTIVE');
  assert(terms.get('term-base-2027-2028')?.status === 'INACTIVE', 'AY 2027 base term becomes INACTIVE');
  assert(terms.get('term-midterm-2029-2030')?.status === 'UPCOMING', 'AY 2029 exam terms are created UPCOMING');
}

// ---------------------------------------------------------------------------
await db.dropDatabase();
await client.close();
console.log(`\nacademic-year rollover: ${passes} passed, ${failures} failed`);
process.exitCode = failures === 0 ? 0 : 1;
