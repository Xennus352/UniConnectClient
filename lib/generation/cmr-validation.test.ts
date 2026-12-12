// lib/generation/cmr-validation.test.ts
//
// Pure, database-free tests for lib/generation/cmr-validation.ts.
//
// Run with:
//   node --experimental-transform-types --test lib/generation/cmr-validation.test.ts

import { validateCmrForGeneration } from './cmr-validation.ts';
import type {
  CourseMeetingRequirementRef,
  CourseRef,
  SectionRef,
  SolverInput,
  StaffRef,
  TeachingAssignmentRef,
  TimeSlotRef,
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

const SEMESTER_ID = 'sem-1';
const UNIT_ID = 'unit-cs';

function slots(count: number): TimeSlotRef[] {
  return Array.from({ length: count }, (_, i) => ({
    _id: `slot-${i + 1}`,
    periodNo: i + 1,
    startTime: `0${8 + i}:00`,
    endTime: `0${9 + i}:00`,
    displayOrder: i + 1,
  }));
}

function course(id: string, code = id.toUpperCase(), isRequired = true): CourseRef {
  return {
    _id: id,
    courseCode: code,
    courseName: `Course ${code}`,
    semesterId: SEMESTER_ID,
    semesterNo: 1,
    unitId: UNIT_ID,
    unitName: 'CS',
    isRequired,
  };
}

function staff(id: string): StaffRef {
  return { _id: id, staffName: `Lecturer ${id}`, unitId: UNIT_ID, unitName: 'CS' };
}

function section(id: string): SectionRef {
  return { _id: id, sectionName: id.replace('sec-', 'Section ') };
}

function cmr(
  courseId: string,
  sessionsPerWeek: number,
  periodsPerSession: number,
  meetingType = 'LECTURE',
  index = 0,
): CourseMeetingRequirementRef {
  return {
    _id: `cmr-${courseId}-${meetingType}-${index}`,
    courseId,
    meetingType: meetingType as CourseMeetingRequirementRef['meetingType'],
    sessionsPerWeek,
    periodsPerSession,
  };
}

interface CourseSpec {
  course: CourseRef;
  staff?: StaffRef;
  section?: SectionRef;
  requirements: CourseMeetingRequirementRef[];
}

function buildInput(specs: CourseSpec[], slotCount = 6): SolverInput {
  const assignments: TeachingAssignmentRef[] = [];
  const requirementsByCourse = new Map<string, CourseMeetingRequirementRef[]>();

  specs.forEach((spec, i) => {
    const stf = spec.staff ?? staff(`staff-${i + 1}`);
    const sec = spec.section ?? section('sec-A');
    assignments.push({
      _id: `ta-${i + 1}`,
      courseId: spec.course._id,
      course: spec.course,
      staffId: stf._id,
      staff: stf,
      sectionId: sec._id,
      section: sec,
      assignmentStatus: 'ACTIVE',
    });
    requirementsByCourse.set(spec.course._id, spec.requirements);
  });

  const sectionMap = new Map<string, SectionRef>();
  for (const spec of specs) {
    const sec = spec.section ?? section('sec-A');
    sectionMap.set(sec._id, sec);
  }

  return {
    generationId: 'gen-1',
    scope: null,
    assignments,
    groupMembersByGroup: new Map(),
    requirementsByCourse,
    timeSlots: slots(slotCount),
    semesters: new Map([[SEMESTER_ID, { _id: SEMESTER_ID, semesterNo: 1 }]]),
    sections: sectionMap,
  };
}

function codes(result: ReturnType<typeof validateCmrForGeneration>): string[] {
  return result.issues.map((i) => i.code);
}

// ---------------------------------------------------------------------------
// CM1: a normal 2x2 course is VALID
// ---------------------------------------------------------------------------
{
  const c = course('cst-1102');
  const result = validateCmrForGeneration(
    buildInput([{ course: c, requirements: [cmr(c._id, 2, 2)] }]),
  );
  assertEqual(result.status, 'VALID', 'CM1 normal course is VALID');
  assertEqual(result.issues.length, 0, 'CM1 no issues');
  assertEqual(result.summary.courses, 1, 'CM1 one course checked');
}

// ---------------------------------------------------------------------------
// CM2: a single 1-period requirement is legitimate (not flagged)
// ---------------------------------------------------------------------------
{
  const c = course('cst-1103');
  const result = validateCmrForGeneration(
    buildInput([{ course: c, requirements: [cmr(c._id, 1, 1)] }]),
  );
  assertEqual(result.status, 'VALID', 'CM2 a single 1-period row is valid');
}

// ---------------------------------------------------------------------------
// CM3: fragmentation into 4 separate 1-period meetings is a WARNING
// ---------------------------------------------------------------------------
{
  const c = course('cst-1223');
  const requirements = [0, 1, 2, 3].map((i) => cmr(c._id, 1, 1, 'LECTURE', i));
  const result = validateCmrForGeneration(buildInput([{ course: c, requirements }]));
  assertEqual(result.status, 'WARNING', 'CM3 fragmented CMR is a warning, not invalid');
  assert(codes(result).includes('CMR_FRAGMENTED_SINGLE_PERIOD'), 'CM3 fragmentation warning raised');
  const issue = result.issues.find((i) => i.code === 'CMR_FRAGMENTED_SINGLE_PERIOD');
  assert(!!issue?.suggestion, 'CM3 warning carries a suggested correction');
  assertEqual(issue?.requirementIds.length, 4, 'CM3 warning identifies the CMR rows');
  assertEqual(result.summary.errors, 0, 'CM3 no blocking errors');
}

// ---------------------------------------------------------------------------
// CM3b: a single "4 sessions x 1 period" row is the same fragmentation shape
// ---------------------------------------------------------------------------
{
  const c = course('cst-3226');
  const result = validateCmrForGeneration(buildInput([{ course: c, requirements: [cmr(c._id, 4, 1)] }]));
  assertEqual(result.status, 'WARNING', 'CM3b single 4x1 row is flagged as fragmentation');
  assert(codes(result).includes('CMR_FRAGMENTED_SINGLE_PERIOD'), 'CM3b fragmentation warning raised');
}

// ---------------------------------------------------------------------------
// CM3c: two 1-period sessions are legitimate and are not flagged
// ---------------------------------------------------------------------------
{
  const c = course('cst-3301');
  const result = validateCmrForGeneration(buildInput([{ course: c, requirements: [cmr(c._id, 2, 1)] }]));
  assertEqual(result.status, 'VALID', 'CM3c 2x1 is not fragmentation');
}

// ---------------------------------------------------------------------------
// CM4: missing CMR is DEFINITE_INVALID
// ---------------------------------------------------------------------------
{
  const c = course('cst-1104');
  const result = validateCmrForGeneration(buildInput([{ course: c, requirements: [] }]));
  assertEqual(result.status, 'INVALID', 'CM4 missing CMR blocks generation');
  assert(codes(result).includes('CMR_MISSING'), 'CM4 missing CMR code');
}

// ---------------------------------------------------------------------------
// CM5: more sessions than teaching days is DEFINITE_INVALID
// ---------------------------------------------------------------------------
{
  const c = course('cst-1105');
  const result = validateCmrForGeneration(buildInput([{ course: c, requirements: [cmr(c._id, 6, 1)] }]));
  assertEqual(result.status, 'INVALID', 'CM5 six sessions per week is invalid');
  assert(codes(result).includes('CMR_MORE_SESSIONS_THAN_DAYS'), 'CM5 session/day code');
}

// ---------------------------------------------------------------------------
// CM6: a block longer than the teaching day is DEFINITE_INVALID
// ---------------------------------------------------------------------------
{
  const c = course('cst-1106');
  const result = validateCmrForGeneration(buildInput([{ course: c, requirements: [cmr(c._id, 1, 7)] }]));
  assertEqual(result.status, 'INVALID', 'CM6 seven-period block is invalid');
  assert(codes(result).includes('CMR_BLOCK_LONGER_THAN_DAY'), 'CM6 block length code');
}

// ---------------------------------------------------------------------------
// CM7: section over the 30 period-slot cap is DEFINITE_INVALID
// ---------------------------------------------------------------------------
{
  const specs: CourseSpec[] = [];
  for (let i = 0; i < 8; i++) {
    const c = course(`cst-120${i}`, `CST-120${i}`);
    specs.push({ course: c, requirements: [cmr(c._id, 2, 2)] });
  }
  const result = validateCmrForGeneration(buildInput(specs));
  assertEqual(result.status, 'INVALID', 'CM7 overloaded section is invalid');
  assert(codes(result).includes('CMR_SECTION_OVER_CAPACITY'), 'CM7 capacity code');
  const issue = result.issues.find((i) => i.code === 'CMR_SECTION_OVER_CAPACITY');
  assert(!!issue?.impact, 'CM7 capacity issue explains the impact');
}

// ---------------------------------------------------------------------------
// CM8: a section that fills every period slot is a WARNING, not an error
// ---------------------------------------------------------------------------
{
  const specs: CourseSpec[] = [];
  for (let i = 0; i < 7; i++) {
    const c = course(`cst-130${i}`, `CST-130${i}`);
    specs.push({ course: c, requirements: [cmr(c._id, 2, 2)] });
  }
  const filler = course('cst-1309', 'CST-1309');
  specs.push({ course: filler, requirements: [cmr(filler._id, 1, 2)] });
  const result = validateCmrForGeneration(buildInput(specs));
  assertEqual(result.status, 'WARNING', 'CM8 exactly full section warns');
  assert(codes(result).includes('CMR_SECTION_NEAR_CAPACITY'), 'CM8 near-capacity code');
  assertEqual(result.summary.errors, 0, 'CM8 full section is not blocking');
}

// ---------------------------------------------------------------------------
// CM8b: a section with a little slack is not flagged at all
// ---------------------------------------------------------------------------
{
  const specs: CourseSpec[] = [];
  for (let i = 0; i < 7; i++) {
    const c = course(`cst-140${i}`, `CST-140${i}`);
    specs.push({ course: c, requirements: [cmr(c._id, 2, 2)] });
  }
  const result = validateCmrForGeneration(buildInput(specs));
  assertEqual(result.status, 'VALID', 'CM8b 28/30 periods is not flagged');
}

// ---------------------------------------------------------------------------
// CM9: validation never mutates the CMR data it inspects
// ---------------------------------------------------------------------------
{
  const c = course('cst-1223');
  const requirements = [0, 1, 2, 3].map((i) => cmr(c._id, 1, 1, 'LECTURE', i));
  const input = buildInput([{ course: c, requirements }]);
  const before = JSON.stringify(input.requirementsByCourse.get(c._id));
  validateCmrForGeneration(input);
  const after = JSON.stringify(input.requirementsByCourse.get(c._id));
  assertEqual(after, before, 'CM9 validation does not rewrite CMR rows');
}

console.log(`cmr-validation: ${passes} passed, ${failures} failed`);
if (failures > 0) process.exitCode = 1;
