// lib/generation/schedule-integrity.test.ts
//
// Pure, database-free regression tests for the independent schedule integrity
// checker. The checker reconstructs lecturer occupancy from final rows; these
// tests prove it rejects every unapproved overlap and accepts only the narrow
// same-section elective co-location exception.
//
// Run with:
//   node --experimental-transform-types lib/generation/schedule-integrity.test.ts

import {
  buildScheduleIntegrityContext,
  formatIntegrityIssues,
  validateScheduleIntegrity,
  type IntegrityScheduleRow,
  type ScheduleIntegrityContext,
} from './schedule-integrity.ts';
import type {
  CourseRef,
  SectionRef,
  SemesterRef,
  SolverInput,
  StaffRef,
  TeachingAssignmentRef,
  TeachingAssignmentGroupMemberRef,
} from '../timetable/solver.ts';

// ---------------------------------------------------------------------------
// Mini test runner
// ---------------------------------------------------------------------------

let passes = 0;
let failures = 0;

function assert(cond: boolean, msg: string): void {
  if (cond) {
    passes++;
  } else {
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

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const semester: SemesterRef = { _id: 'semester-4', semesterNo: 4 };
const sectionA: SectionRef = { _id: 'section-A', sectionName: 'A' };
const sectionB: SectionRef = { _id: 'section-B', sectionName: 'B' };
const sectionCT: SectionRef = { _id: 'section-CT', sectionName: 'CT' };

const staff046: StaffRef = {
  _id: 'staff-STF046',
  staffName: 'STF046',
  unitId: 'unit-1',
  unitName: 'Unit 1',
};
const staff050: StaffRef = {
  _id: 'staff-STF050',
  staffName: 'STF050',
  unitId: 'unit-1',
  unitName: 'Unit 1',
};

function mkCourse(
  id: string,
  code: string,
  isRequired: boolean,
): CourseRef {
  return {
    _id: id,
    courseCode: code,
    courseName: code,
    semesterId: semester._id,
    semesterNo: semester.semesterNo,
    unitId: 'unit-1',
    unitName: 'Unit 1',
    isRequired,
  };
}

function mkAssignment(
  id: string,
  course: CourseRef,
  staff: StaffRef,
  section: SectionRef,
): TeachingAssignmentRef {
  return {
    _id: id,
    courseId: course._id,
    course,
    staffId: staff._id,
    staff,
    sectionId: section._id,
    section,
    assignmentStatus: 'ACTIVE',
  };
}

const requiredA = mkAssignment(
  'ta-required-A',
  mkCourse('course-required-A', 'CST-3254', true),
  staff046,
  sectionA,
);
const requiredB = mkAssignment(
  'ta-required-B',
  mkCourse('course-required-B', 'CST-3254', true),
  staff046,
  sectionB,
);
const electiveA = mkAssignment(
  'ta-elective-A',
  mkCourse('course-elective-A', 'CST-3258', false),
  staff046,
  sectionA,
);
const electiveA2 = mkAssignment(
  'ta-elective-A2',
  mkCourse('course-elective-A2', 'CS-3215', false),
  staff046,
  sectionA,
);
const electiveB = mkAssignment(
  'ta-elective-B',
  mkCourse('course-elective-B', 'CST-3258', false),
  staff046,
  sectionB,
);
const electiveCT2234 = mkAssignment(
  'ta-elective-ct-2234',
  mkCourse('course-elective-ct-2234', 'CT-2234', false),
  staff050,
  sectionCT,
);
const electiveCT2238 = mkAssignment(
  'ta-elective-ct-2238',
  mkCourse('course-elective-ct-2238', 'CT-2238', false),
  staff050,
  sectionCT,
);

function makeContext(
  assignments: TeachingAssignmentRef[],
  groupMembersByGroup: Map<string, TeachingAssignmentGroupMemberRef[]> = new Map(),
): ScheduleIntegrityContext {
  const input: SolverInput = {
    generationId: 'gen-integrity-test',
    scope: new Map([[semester._id, new Set([sectionA._id, sectionB._id, sectionCT._id])]]),
    assignments,
    groupMembersByGroup,
    requirementsByCourse: new Map(),
    timeSlots: [],
    semesters: new Map([[semester._id, semester]]),
    sections: new Map([
      [sectionA._id, sectionA],
      [sectionB._id, sectionB],
      [sectionCT._id, sectionCT],
    ]),
  };
  return buildScheduleIntegrityContext(input);
}

function rowFor(
  assignment: TeachingAssignmentRef,
  overrides: Partial<IntegrityScheduleRow> = {},
): IntegrityScheduleRow {
  return {
    _id: `${assignment._id}-${overrides.dayOfWeek ?? 1}-${overrides.startPeriodNo ?? 1}`,
    scheduleType: 'COURSE',
    meetingType: 'LECTURE',
    staffIds: [assignment.staffId],
    dayOfWeek: 1,
    startPeriodNo: 1,
    endPeriodNo: 2,
    sectionIds: [assignment.sectionId],
    semesterId: assignment.course.semesterId,
    courseCode: assignment.course.courseCode,
    teachingAssignmentId: assignment._id,
    teachingGroupId: null,
    ...overrides,
  };
}

const baseContext = makeContext([
  requiredA,
  requiredB,
  electiveA,
  electiveA2,
  electiveB,
  electiveCT2234,
  electiveCT2238,
]);

function issueCodes(result: ReturnType<typeof validateScheduleIntegrity>): string[] {
  return result.issues.map((issue) => issue.code);
}

// ---------------------------------------------------------------------------
// Required-vs-required
// ---------------------------------------------------------------------------

{
  const result = validateScheduleIntegrity(
    [rowFor(requiredA), rowFor(requiredB)],
    baseContext,
  );
  assert(!result.ok, 'required-vs-required: two sections at once is rejected');
  assert(
    issueCodes(result).includes('STAFF_DOUBLE_BOOKED'),
    'required-vs-required: issue code is STAFF_DOUBLE_BOOKED',
  );
  assert(
    result.issues.some((issue) => issue.staffId === staff046._id),
    'required-vs-required: issue identifies the lecturer',
  );
}

// ---------------------------------------------------------------------------
// Required-vs-elective
// ---------------------------------------------------------------------------

{
  const result = validateScheduleIntegrity(
    [
      rowFor(requiredB, { dayOfWeek: 2, startPeriodNo: 5, endPeriodNo: 6 }),
      rowFor(electiveA, { dayOfWeek: 2, startPeriodNo: 5, endPeriodNo: 6 }),
    ],
    baseContext,
  );
  assert(
    !result.ok,
    'required-vs-elective: an elective cannot co-locate with a required course in another section',
  );
  assert(
    issueCodes(result).includes('STAFF_DOUBLE_BOOKED'),
    'required-vs-elective: issue code is STAFF_DOUBLE_BOOKED',
  );
}

// ---------------------------------------------------------------------------
// Elective-vs-elective across different sections
// ---------------------------------------------------------------------------

{
  const result = validateScheduleIntegrity(
    [rowFor(electiveA), rowFor(electiveB)],
    baseContext,
  );
  assert(
    !result.ok,
    'elective-vs-elective: different sections cannot co-locate',
  );
}

// ---------------------------------------------------------------------------
// Different periods are allowed
// ---------------------------------------------------------------------------

{
  const result = validateScheduleIntegrity(
    [
      rowFor(electiveA, { dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
      rowFor(electiveB, { dayOfWeek: 1, startPeriodNo: 3, endPeriodNo: 4 }),
    ],
    baseContext,
  );
  assert(result.ok, 'different periods: non-overlapping deliveries are accepted');
  assertEqual(result.checkedRows, 2, 'different periods: both rows checked');
  assertEqual(result.checkedStaffSlots, 0, 'different periods: no staff slot has two claims');
}

// ---------------------------------------------------------------------------
// Partial multi-period overlap
// ---------------------------------------------------------------------------

{
  const result = validateScheduleIntegrity(
    [
      rowFor(requiredA, { dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 3 }),
      rowFor(requiredB, { dayOfWeek: 1, startPeriodNo: 3, endPeriodNo: 4 }),
    ],
    baseContext,
  );
  assert(!result.ok, 'partial multi-period overlap: shared period is rejected');
  assertEqual(result.issues[0]?.period, 3, 'partial multi-period overlap: shared period reported');
}

// ---------------------------------------------------------------------------
// Different rooms cannot mask a conflict
// ---------------------------------------------------------------------------

{
  const result = validateScheduleIntegrity(
    [
      rowFor(requiredA, { roomId: 'room-1', roomNumber: 'N101', building: 'NEW' }),
      rowFor(requiredB, { roomId: 'room-2', roomNumber: 'N102', building: 'NEW' }),
    ],
    baseContext,
  );
  assert(!result.ok, 'different rooms: same lecturer/time is still a conflict');
}

// ---------------------------------------------------------------------------
// Approved same-section elective co-location
// ---------------------------------------------------------------------------

{
  const result = validateScheduleIntegrity(
    [
      rowFor(electiveCT2234, { dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
      rowFor(electiveCT2238, { dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
    ],
    baseContext,
  );
  assert(
    result.ok,
    'approved co-location: same-section elective LECTUREs in the exact same window are accepted',
  );
  assertEqual(result.checkedRows, 2, 'approved co-location: both rows checked');
}

// ---------------------------------------------------------------------------
// Combined delivery
// ---------------------------------------------------------------------------

{
  const groupCourse = mkCourse('course-combined', 'CST-1141', true);
  const groupMemberA = mkAssignment(
    'ta-group-A',
    groupCourse,
    staff046,
    sectionA,
  );
  const groupMemberB = mkAssignment(
    'ta-group-B',
    groupCourse,
    staff046,
    sectionB,
  );
  const groupMembers: TeachingAssignmentGroupMemberRef[] = [
    { assignment: groupMemberA, group: { _id: 'group-1', course: groupCourse } },
    { assignment: groupMemberB, group: { _id: 'group-1', course: groupCourse } },
  ];
  const context = makeContext(
    [groupMemberA, groupMemberB, electiveA],
    new Map([['group-1', groupMembers]]),
  );

  const groupRow: IntegrityScheduleRow = {
    _id: 'row-group-1',
    scheduleType: 'COURSE',
    meetingType: 'LECTURE',
    staffIds: [staff046._id],
    dayOfWeek: 1,
    startPeriodNo: 1,
    endPeriodNo: 2,
    sectionIds: [sectionA._id, sectionB._id],
    semesterId: semester._id,
    courseCode: groupCourse.courseCode,
    teachingAssignmentId: null,
    teachingGroupId: 'group-1',
  };

  const result = validateScheduleIntegrity(
    [groupRow, rowFor(electiveA)],
    context,
  );
  assert(!result.ok, 'combined delivery: a combined row blocks an elective co-location');
}

// ---------------------------------------------------------------------------
// LAB + LECTURE with the same lecturer
// ---------------------------------------------------------------------------

{
  const result = validateScheduleIntegrity(
    [
      rowFor(electiveA, { meetingType: 'LAB' }),
      rowFor(electiveA2, { meetingType: 'LECTURE' }),
    ],
    baseContext,
  );
  assert(!result.ok, 'LAB+LECTURE: same lecturer/section/window is rejected');
}

// ---------------------------------------------------------------------------
// Post-solve transformation
// ---------------------------------------------------------------------------

{
  const before = validateScheduleIntegrity(
    [
      rowFor(requiredA, { dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
      rowFor(requiredB, { dayOfWeek: 1, startPeriodNo: 3, endPeriodNo: 4 }),
    ],
    baseContext,
  );
  assert(before.ok, 'post-solve transformation: initial rows are valid');

  const after = validateScheduleIntegrity(
    [
      rowFor(requiredA, { dayOfWeek: 1, startPeriodNo: 1, endPeriodNo: 2 }),
      rowFor(requiredB, { dayOfWeek: 1, startPeriodNo: 2, endPeriodNo: 3 }),
    ],
    baseContext,
  );
  assert(!after.ok, 'post-solve transformation: moving a row into an overlap is rejected');
}

// ---------------------------------------------------------------------------
// Room allocation masking
// ---------------------------------------------------------------------------

{
  // The allocator only adds room fields. It must not be able to turn a
  // lecturer double-booking into an accepted row.
  const result = validateScheduleIntegrity(
    [
      rowFor(requiredA, { roomId: 'room-MAIN-M101', roomNumber: 'M101', building: 'MAIN' }),
      rowFor(requiredB, { roomId: 'room-NEW-N201', roomNumber: 'N201', building: 'NEW' }),
    ],
    baseContext,
  );
  assert(!result.ok, 'room allocation masking: room fields cannot hide a staff conflict');
}

// ---------------------------------------------------------------------------
// P108 reproduction rows
// ---------------------------------------------------------------------------

{
  const result = validateScheduleIntegrity(
    [
      rowFor(requiredB, { dayOfWeek: 2, startPeriodNo: 5, endPeriodNo: 6 }),
      rowFor(electiveA, { dayOfWeek: 2, startPeriodNo: 5, endPeriodNo: 6 }),
    ],
    baseContext,
  );
  assert(!result.ok, 'P108 reproduction: STF046 CST-3254-B + CST-3258-A is rejected');
  assert(
    result.issues.some(
      (issue) => issue.staffId === staff046._id && issue.day === 2 && issue.period === 5,
    ),
    'P108 reproduction: the checker reports STF046 day 2 period 5',
  );
  assert(
    formatIntegrityIssues(result).includes('STAFF_DOUBLE_BOOKED'),
    'P108 reproduction: formatted report names the integrity code',
  );
}

// ---------------------------------------------------------------------------
// Fixed-schedule equivalent of the P108 rows is accepted
// ---------------------------------------------------------------------------

{
  const result = validateScheduleIntegrity(
    [
      rowFor(requiredB, { dayOfWeek: 3, startPeriodNo: 3, endPeriodNo: 4 }),
      rowFor(electiveA, { dayOfWeek: 1, startPeriodNo: 5, endPeriodNo: 6 }),
      rowFor(electiveA, { _id: 'row-elective-A-day2', dayOfWeek: 2, startPeriodNo: 5, endPeriodNo: 6 }),
    ],
    baseContext,
  );
  assert(result.ok, 'fixed P108 schedule: the non-overlapping rows are accepted');
}

// ---------------------------------------------------------------------------
// Unknown assignment / duplicate / invalid rows
// ---------------------------------------------------------------------------

{
  const unknown = validateScheduleIntegrity(
    [
      rowFor(requiredA, {
        teachingAssignmentId: 'ta-does-not-exist',
      }),
    ],
    baseContext,
  );
  assert(!unknown.ok, 'unknown assignment: row is rejected');
  assert(
    issueCodes(unknown).includes('UNKNOWN_ASSIGNMENT'),
    'unknown assignment: issue code is UNKNOWN_ASSIGNMENT',
  );
}

{
  const duplicate = validateScheduleIntegrity(
    [
      rowFor(electiveA, { _id: 'row-duplicate-1' }),
      rowFor(electiveA, { _id: 'row-duplicate-2' }),
    ],
    baseContext,
  );
  assert(!duplicate.ok, 'duplicate delivery: identical rows are rejected');
  assert(
    issueCodes(duplicate).includes('DUPLICATE_COURSE_ROW'),
    'duplicate delivery: issue code is DUPLICATE_COURSE_ROW',
  );
}

{
  const invalid = validateScheduleIntegrity(
    [
      rowFor(requiredA, {
        staffIds: [],
        sectionIds: [],
      }),
    ],
    baseContext,
  );
  assert(!invalid.ok, 'invalid row: missing staff/section is rejected');
  assert(
    issueCodes(invalid).includes('INVALID_COURSE_ROW'),
    'invalid row: issue code is INVALID_COURSE_ROW',
  );
}

// ---------------------------------------------------------------------------
// Non-COURSE rows are ignored (LMS/ASSIGNMENT reservations do not occupy staff)
// ---------------------------------------------------------------------------

{
  const filler: IntegrityScheduleRow = {
    _id: 'filler-1',
    scheduleType: 'LMS',
    meetingType: null,
    staffIds: [staff046._id],
    dayOfWeek: 1,
    startPeriodNo: 1,
    endPeriodNo: 2,
    sectionIds: [sectionA._id],
    semesterId: semester._id,
    courseCode: 'LMS',
    teachingAssignmentId: null,
    teachingGroupId: null,
  };
  const result = validateScheduleIntegrity(
    [rowFor(requiredA), filler],
    baseContext,
  );
  assert(result.ok, 'non-COURSE reservations do not create lecturer occupancy');
  assertEqual(result.checkedRows, 1, 'non-COURSE reservations are not counted as course rows');
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

console.log(`\n${passes} passed, ${failures} failed`);
process.exitCode = failures === 0 ? 0 : 1;
