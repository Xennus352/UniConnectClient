// lib/generation/assignment-validation.test.ts
//
// Pure, database-free tests for lib/generation/assignment-validation.ts.
//
// Run with:
//   node --experimental-transform-types --test lib/generation/assignment-validation.test.ts

import {
  validateAssignmentsForGeneration,
  type StaffActivityLike,
} from './assignment-validation.ts';
import type {
  CourseRef,
  SectionRef,
  StaffRef,
  TeachingAssignmentRef,
} from '../timetable/solver.ts';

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

const sem1 = 'semester-1';

function course(id: string, semesterId: string | null = sem1, unitId = 'unit-cs'): CourseRef {
  return {
    _id: id,
    courseCode: id.toUpperCase(),
    courseName: `Course ${id}`,
    semesterId,
    semesterNo: 2,
    unitId,
    unitName: 'CS',
    isRequired: true,
  };
}

function staff(id: string, unitId = 'unit-cs'): StaffRef {
  return { _id: id, staffName: `Lecturer ${id}`, unitId, unitName: 'CS' };
}

const section: SectionRef = { _id: 'section-A', sectionName: 'A' };

function assignment(
  id: string,
  crs: CourseRef,
  stf: StaffRef,
  status = 'ACTIVE',
): TeachingAssignmentRef {
  return {
    _id: id,
    courseId: crs._id,
    course: crs,
    staffId: stf._id,
    staff: stf,
    sectionId: section._id,
    section,
    assignmentStatus: status,
  };
}

function courseMapFor(...courses: CourseRef[]) {
  return new Map(
    courses.map((c) => [c._id, { semesterId: c.semesterId, unitId: c.unitId, courseCode: c.courseCode }]),
  );
}

function staffMapFor(...staffRows: StaffRef[]) {
  return new Map(staffRows.map((s) => [s._id, { unitId: s.unitId, staffName: s.staffName }]));
}

const active: StaffActivityLike = { active: true, status: 'ACTIVE' };
const inactive: StaffActivityLike = { active: false, status: 'ACCOUNT_DISABLED' };

// ---------------------------------------------------------------------------
// AV1: different lecturers on the same section are valid
// ---------------------------------------------------------------------------
{
  const c1 = course('cst-1101');
  const c2 = course('cst-1102');
  const s1 = staff('staff-1');
  const s2 = staff('staff-2');
  const s3 = staff('staff-3');

  const result = validateAssignmentsForGeneration(
    [
      assignment('a-1', c1, s1),
      assignment('a-2', c2, s2),
      assignment('a-3', course('cst-1103'), s3),
    ],
    null,
    courseMapFor(c1, c2, course('cst-1103')),
    staffMapFor(s1, s2, s3),
    new Map([
      [s1._id, active],
      [s2._id, active],
      [s3._id, active],
    ]),
  );

  assertEqual(result.errors.length, 0, 'AV1 no errors for different lecturers on one section');
}

// ---------------------------------------------------------------------------
// AV2: same course+section with a different lecturer is a duplicate
// ---------------------------------------------------------------------------
{
  const c = course('cst-1212');
  const s1 = staff('staff-1');
  const s2 = staff('staff-2');
  const result = validateAssignmentsForGeneration(
    [assignment('a-1', c, s1), assignment('a-2', c, s2)],
    null,
    courseMapFor(c),
    staffMapFor(s1, s2),
    new Map([
      [s1._id, active],
      [s2._id, active],
    ]),
  );
  assertEqual(result.errors.length, 1, 'AV2 duplicate course+section blocks once');
  assert(
    result.errors[0].reason.includes('Duplicate teaching assignment'),
    'AV2 duplicate error names the cause',
  );
  assertEqual(result.errors[0].blocking, true, 'AV2 duplicate is blocking');
}

// ---------------------------------------------------------------------------
// AV3: a cancelled duplicate does not block
// ---------------------------------------------------------------------------
{
  const c = course('cst-1212');
  const s1 = staff('staff-1');
  const s2 = staff('staff-2');
  const result = validateAssignmentsForGeneration(
    [assignment('a-1', c, s1, 'CANCELLED'), assignment('a-2', c, s2)],
    null,
    courseMapFor(c),
    staffMapFor(s1, s2),
    new Map([
      [s1._id, active],
      [s2._id, active],
    ]),
  );
  assertEqual(result.errors.length, 0, 'AV3 cancelled duplicate is ignored');
}

// ---------------------------------------------------------------------------
// AV4: inactive lecturer for the term blocks the assignment
// ---------------------------------------------------------------------------
{
  const c = course('cst-1101');
  const s1 = staff('staff-1');
  const result = validateAssignmentsForGeneration(
    [assignment('a-1', c, s1)],
    null,
    courseMapFor(c),
    staffMapFor(s1),
    new Map([[s1._id, inactive]]),
  );
  assertEqual(result.errors.length, 1, 'AV4 inactive lecturer blocks generation');
  assert(
    result.errors[0].reason.includes('not active for the selected academic term'),
    'AV4 inactivity reason is explicit',
  );
}

// ---------------------------------------------------------------------------
// AV5: no staffActivity map means activity is simply not enforced
// ---------------------------------------------------------------------------
{
  const c = course('cst-1101');
  const s1 = staff('staff-1');
  const result = validateAssignmentsForGeneration(
    [assignment('a-1', c, s1)],
    null,
    courseMapFor(c),
    staffMapFor(s1),
  );
  assertEqual(result.errors.length, 0, 'AV5 omitted activity map is not treated as inactive');
}

// ---------------------------------------------------------------------------
// AV6: out-of-scope assignment is skipped
// ---------------------------------------------------------------------------
{
  const inScopeCourse = course('cst-1101', sem1);
  const outScopeCourse = course('cst-2201', 'semester-3');
  const s1 = staff('staff-1');
  const s2 = staff('staff-2');
  const result = validateAssignmentsForGeneration(
    [assignment('a-1', inScopeCourse, s1), assignment('a-2', outScopeCourse, s2)],
    new Map([[sem1, new Set([section._id])]]),
    courseMapFor(inScopeCourse, outScopeCourse),
    staffMapFor(s1, s2),
    new Map([
      [s1._id, active],
      [s2._id, inactive],
    ]),
  );
  assertEqual(result.errors.length, 0, 'AV6 out-of-scope assignments are not validated');
}

// ---------------------------------------------------------------------------
// AV7: cross-unit assignment blocks
// ---------------------------------------------------------------------------
{
  const c = course('cst-1101', sem1, 'unit-cs');
  const s1 = staff('staff-1', 'unit-other');
  const result = validateAssignmentsForGeneration(
    [assignment('a-1', c, s1)],
    null,
    courseMapFor(c),
    staffMapFor(s1),
    new Map([[s1._id, active]]),
  );
  assertEqual(result.errors.length, 1, 'AV7 cross-unit assignment blocks');
  assert(
    result.errors[0].reason.includes('not in same unit'),
    'AV7 cross-unit reason is explicit',
  );
}

// ---------------------------------------------------------------------------
// AV8: missing course and staff references block
// ---------------------------------------------------------------------------
{
  const c = course('cst-1101');
  const s1 = staff('staff-1');
  const missingCourse = {
    ...assignment('a-1', c, s1),
    courseId: 'course-missing',
    course: null,
  } as unknown as TeachingAssignmentRef;
  const missingStaff = {
    ...assignment('a-2', c, s1),
    staffId: 'staff-missing',
    staff: null,
  } as unknown as TeachingAssignmentRef;
  const result = validateAssignmentsForGeneration(
    [missingCourse, missingStaff],
    null,
    courseMapFor(c),
    staffMapFor(s1),
    new Map([[s1._id, active]]),
  );
  assertEqual(result.errors.length, 2, 'AV8 missing course and staff both block');
}

console.log(`assignment-validation: ${passes} passed, ${failures} failed`);
if (failures > 0) process.exitCode = 1;
