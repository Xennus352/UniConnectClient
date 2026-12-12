// lib/generation/publish-validation.test.ts
//
// Pure publish-validation tests with synthetic fixtures. No database, no
// solver call, no mutation.
// Run with:
//   node --experimental-transform-types lib/generation/publish-validation.test.ts

import {
  validatePublish,
  type PublishContext,
  type PublishCourseRef,
} from './publish-validation.ts';
import { computeResultHash } from './result-hash.ts';
import type { AttemptScopedScheduleRow, GenerationDoc } from './worker.ts';
import type {
  CourseMeetingRequirementRef,
  SectionRef,
  StaffRef,
  TeachingAssignmentRef,
  TimeSlotRef,
} from '../timetable/solver.ts';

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

const course: PublishCourseRef = {
  _id: 'course-CS-401',
  courseCode: 'CS-401',
  courseName: 'Software Engineering',
  semesterId: 'semester-4',
  semesterNo: 4,
  unitId: 'unit-cs',
  unitName: 'CS',
  isRequired: true,
  majorCode: 'CS',
};

const staff: StaffRef = {
  _id: 'staff-1',
  staffName: 'Daw Lecturer',
  unitId: 'unit-cs',
  unitName: 'CS',
};

const section: SectionRef = { _id: 'section-A', sectionName: 'A' };

const assignment: TeachingAssignmentRef = {
  _id: 'ta-1',
  courseId: course._id,
  course,
  staffId: staff._id,
  staff,
  sectionId: section._id,
  section,
  assignmentStatus: 'ACTIVE',
};

const slot: TimeSlotRef = {
  _id: 'slot-1',
  periodNo: 1,
  startTime: '09:00',
  endTime: '09:50',
  displayOrder: 1,
};

const requirement: CourseMeetingRequirementRef = {
  _id: 'cmr-1',
  courseId: course._id,
  meetingType: 'LECTURE',
  sessionsPerWeek: 1,
  periodsPerSession: 1,
};

function row(overrides: Partial<AttemptScopedScheduleRow> = {}): AttemptScopedScheduleRow {
  return {
    _id: 'sch-1',
    generationId: 'g1',
    generationAttemptId: 'attempt-1',
    termId: 'term-1',
    teachingAssignmentId: assignment._id,
    teachingGroupId: null,
    dayOfWeek: 1,
    startSlotId: slot._id,
    endSlotId: slot._id,
    startPeriodNo: 1,
    endPeriodNo: 1,
    scheduleStatus: 'PENDING',
    scheduleType: 'COURSE',
    meetingType: 'LECTURE',
    courseCode: course.courseCode,
    courseName: course.courseName,
    staffName: staff.staffName,
    staffIds: [staff._id],
    sectionName: section.sectionName,
    sectionIds: [section._id],
    semesterId: course.semesterId ?? null,
    semesterNo: course.semesterNo ?? null,
    createdAt: new Date(0),
    ...overrides,
  };
}

function generation(overrides: Partial<GenerationDoc> = {}): GenerationDoc {
  return {
    _id: 'g1',
    termId: 'term-1',
    generatedByStaffId: 'staff-1',
    generatedByRole: 'hod',
    status: 'COMPLETED',
    generationAttemptId: 'attempt-1',
    leaseExpiresAt: null,
    persistenceStatus: 'COMPLETED',
    expectedScheduleCount: 1,
    persistedScheduleCount: 1,
    resultHash: computeResultHash([row()]),
    ...overrides,
  };
}

function context(overrides: Partial<PublishContext> = {}): PublishContext {
  const schedules = overrides.schedules ?? [row()];
  const base: PublishContext = {
    generation: generation({
      expectedScheduleCount: schedules.length,
      persistedScheduleCount: schedules.length,
      resultHash: computeResultHash(schedules),
    }),
    schedules,
    assignments: [assignment],
    groups: new Map(),
    courses: new Map([[course._id, course]]),
    staff: new Map([[staff._id, staff]]),
    requirementsByCourse: new Map([[course._id, [requirement]]]),
    timeSlots: new Map([[slot._id, slot]]),
    sections: new Map([[section._id, section]]),
    scope: new Map([['semester-4', new Set([section._id])]]),
    cohortMajorsBySection: new Map([[section._id, new Set(['CS'])]]),
    majorCodes: new Set(['CS', 'CST']),
  };
  return { ...base, ...overrides };
}

function codes(ctx: PublishContext): string[] {
  return validatePublish(ctx).issues.map((issue) => issue.code);
}

function valid(): void {
  const result = validatePublish(context());
  assertEqual(result.ok, true, 'valid context publishes');
  assertEqual(result.issues, [], 'valid context has no issues');
}

function statusAndAttempt(): void {
  assertEqual(
    validatePublish(context({ generation: generation({ status: 'PENDING' }) })).ok,
    false,
    'PENDING generation cannot publish',
  );
  assert(
    codes(context({ generation: generation({ status: 'GENERATING' }) })).includes(
      'GENERATION_NOT_COMPLETED',
    ),
    'status error reported',
  );
  assert(
    codes(context({ generation: generation({ generationAttemptId: null }) })).includes(
      'NO_ATTEMPT_ID',
    ),
    'legacy draft without attempt is refused',
  );
  assert(
    codes(context({ generation: generation({ persistenceStatus: 'PERSISTING' }) })).includes(
      'PERSISTENCE_NOT_COMPLETED',
    ),
    'incomplete persistence is refused',
  );
}

function countAndHash(): void {
  assert(
    codes(context({ generation: generation({ expectedScheduleCount: 2 }) })).includes(
      'SCHEDULE_COUNT_MISMATCH',
    ),
    'expected count mismatch is detected',
  );
  assert(
    codes(context({ generation: generation({ persistedScheduleCount: 2 }) })).includes(
      'PERSISTED_COUNT_MISMATCH',
    ),
    'persisted count mismatch is detected',
  );
  assert(
    codes(context({ generation: generation({ resultHash: 'deadbeef' }) })).includes(
      'RESULT_HASH_MISMATCH',
    ),
    'result hash mismatch is detected',
  );
  assert(
    codes(context({ generation: generation({ resultHash: null }) })).includes(
      'NO_RESULT_HASH',
    ),
    'missing result hash is detected',
  );

  const edited = validatePublish(
    context({
      generation: generation({
        editedAfterPersistence: true,
        expectedScheduleCount: 99,
        resultHash: 'stale',
      }),
    }),
  );
  assertEqual(edited.ok, true, 'edited draft is revalidated structurally');
  assert(
    edited.issues.some((issue) => issue.code === 'DRAFT_EDITED_AFTER_PERSISTENCE'),
    'edited draft carries a warning',
  );
}

function structure(): void {
  const wrongAttempt = row({ generationAttemptId: 'attempt-old' });
  assert(
    codes(context({ schedules: [wrongAttempt] })).includes('SCHEDULE_WRONG_ATTEMPT'),
    'row from another attempt is refused',
  );

  const wrongTerm = row({ termId: 'term-old' });
  assert(
    codes(context({ schedules: [wrongTerm] })).includes('SCHEDULE_WRONG_TERM'),
    'row from another term is refused',
  );

  const unknown = row({ teachingAssignmentId: 'ta-unknown' });
  assert(
    codes(context({ schedules: [unknown] })).includes('UNKNOWN_ASSIGNMENT'),
    'unknown assignment is refused',
  );

  const mismatch = row({ courseCode: 'CS-999' });
  assert(
    codes(context({ schedules: [mismatch] })).includes('SCHEDULE_COURSE_MISMATCH'),
    'row course code must match its assignment',
  );

  const noUnit = {
    ...staff,
    _id: staff._id,
    unitId: null,
  };
  assert(
    codes(
      context({
        staff: new Map([[staff._id, noUnit]]),
        assignments: [{ ...assignment, staff: noUnit }],
      }),
    ).includes('UNRESOLVED_UNIT'),
    'unresolved unit is refused',
  );

  const otherUnit = { ...staff, unitId: 'unit-other' };
  assert(
    codes(
      context({
        staff: new Map([[staff._id, otherUnit]]),
        assignments: [{ ...assignment, staff: otherUnit }],
      }),
    ).includes('UNIT_MISMATCH'),
    'cross-unit lecturer is refused',
  );
}

function scopeAndRooms(): void {
  const outOfScope = context({
    scope: new Map([['semester-4', new Set(['section-B'])]]),
  });
  assert(codes(outOfScope).includes('OUT_OF_SCOPE_COURSE'), 'out-of-scope delivery is refused');

  const roomRow = row({ roomId: 'room-1' });
  const roomRow2 = row({
    _id: 'sch-2',
    roomId: 'room-1',
    teachingAssignmentId: 'ta-2',
    courseCode: 'CS-402',
    staffIds: ['staff-2'],
    sectionIds: ['section-B'],
  });
  const staff2 = { ...staff, _id: 'staff-2' };
  const section2 = { _id: 'section-B', sectionName: 'B' };
  const assignment2: TeachingAssignmentRef = {
    ...assignment,
    _id: 'ta-2',
    courseId: 'course-CS-402',
    course: { ...course, _id: 'course-CS-402', courseCode: 'CS-402' },
    staffId: 'staff-2',
    staff: staff2,
    sectionId: 'section-B',
    section: section2,
  };
  const roomContext = context({
    schedules: [roomRow, roomRow2],
    assignments: [assignment, assignment2],
    courses: new Map([
      [course._id, course],
      ['course-CS-402', assignment2.course],
    ]),
    staff: new Map([
      [staff._id, staff],
      ['staff-2', staff2],
    ]),
    sections: new Map([
      [section._id, section],
      ['section-B', section2],
    ]),
    requirementsByCourse: new Map(),
    scope: null,
  });
  assert(codes(roomContext).includes('ROOM_CONFLICT'), 'room double booking is refused');
}

function conflictsAndPeriods(): void {
  const second = row({
    _id: 'sch-2',
    teachingAssignmentId: 'ta-2',
    sectionIds: ['section-B'],
    sectionName: 'B',
  });
  const slot2: TimeSlotRef = {
    _id: 'slot-2',
    periodNo: 2,
    startTime: '09:50',
    endTime: '10:40',
    displayOrder: 2,
  };
  const lecturerClash = context({
    schedules: [row(), { ...second, teachingAssignmentId: 'ta-2' }],
    assignments: [
      assignment,
      {
        ...assignment,
        _id: 'ta-2',
        courseId: 'course-CS-402',
        course: { ...course, _id: 'course-CS-402', courseCode: 'CS-402' },
        sectionId: 'section-B',
        section: { _id: 'section-B', sectionName: 'B' },
      },
    ],
    courses: new Map([
      [course._id, course],
      ['course-CS-402', { ...course, _id: 'course-CS-402', courseCode: 'CS-402' }],
    ]),
    timeSlots: new Map([
      [slot._id, slot],
      [slot2._id, slot2],
    ]),
    requirementsByCourse: new Map(),
    scope: null,
  });
  assert(codes(lecturerClash).includes('LECTURER_CONFLICT'), 'lecturer clash is refused');

  const tooFewPeriods = context({
    generation: generation({
      expectedScheduleCount: 1,
      persistedScheduleCount: 1,
      resultHash: computeResultHash([row()]),
    }),
    requirementsByCourse: new Map([
      [
        course._id,
        [{ ...requirement, sessionsPerWeek: 2, periodsPerSession: 1 }],
      ],
    ]),
  });
  assert(
    codes(tooFewPeriods).includes('WEEKLY_PERIODS_MISMATCH'),
    'weekly period completeness is enforced',
  );
}

function curriculum(): void {
  const sectionCs: SectionRef = { _id: 'section-CS', sectionName: 'CS' };
  const gapCourse: PublishCourseRef = {
    ...course,
    _id: 'course-CS-402',
    courseCode: 'CS-402',
    majorCode: 'CS',
    isRequired: true,
  };
  const gapAssignment: TeachingAssignmentRef = {
    ...assignment,
    _id: 'ta-2',
    courseId: gapCourse._id,
    course: gapCourse,
    sectionId: sectionCs._id,
    section: sectionCs,
  };
  const reachable = context({
    schedules: [row()],
    assignments: [assignment, gapAssignment],
    courses: new Map([
      [course._id, course],
      [gapCourse._id, gapCourse],
    ]),
    sections: new Map([
      [section._id, section],
      [sectionCs._id, sectionCs],
    ]),
    scope: new Map([['semester-4', new Set([section._id, sectionCs._id])]]),
    cohortMajorsBySection: new Map([
      [section._id, new Set(['CS'])],
      [sectionCs._id, new Set(['CS'])],
    ]),
    requirementsByCourse: new Map(),
  });
  assertEqual(
    codes(reachable).includes('CURRICULUM_GAP'),
    true,
    'required dedicated-cohort course must be scheduled',
  );

  const mixed = context({
    sections: new Map([[section._id, { _id: section._id, sectionName: 'A' }]]),
    scope: new Map([['semester-4', new Set([section._id])]]),
    cohortMajorsBySection: new Map([[section._id, new Set(['CS', 'CST'])]]),
  });
  assertEqual(codes(mixed).includes('CURRICULUM_GAP'), false, 'mixed-major section skips coverage');
}

/**
 * Elective co-location must not be reported as a room double-booking.
 *
 * The solver schedules all alternatives of ONE elective block in the same
 * window (a student takes exactly one of them) and the room allocator gives
 * all of them the same physical room. Publish validation must accept that
 * co-location, while still refusing real room double bookings.
 */
function electiveBlockCoLocation(): void {
  const sectionA: SectionRef = { _id: 'section-A', sectionName: 'A' };
  const sectionB: SectionRef = { _id: 'section-B', sectionName: 'B' };

  const mkCourse = (id: string, code: string, isRequired: boolean): PublishCourseRef => ({
    ...course,
    _id: id,
    courseCode: code,
    courseName: `Course ${code}`,
    isRequired,
  });
  const mkStaff = (id: string, name: string): StaffRef => ({
    ...staff,
    _id: id,
    staffName: name,
  });
  const mkAssignment = (
    id: string,
    courseRef: PublishCourseRef,
    staffRef: StaffRef,
    sectionRef: SectionRef,
  ): TeachingAssignmentRef => ({
    _id: id,
    courseId: courseRef._id,
    course: courseRef,
    staffId: staffRef._id,
    staff: staffRef,
    sectionId: sectionRef._id,
    section: sectionRef,
    assignmentStatus: 'ACTIVE',
  });

  const elective1 = mkCourse('course-CS-3117', 'CS-3117', false);
  const elective2 = mkCourse('course-CS-3157A', 'CS-3157A', false);
  const elective3 = mkCourse('course-CS-3157B', 'CS-3157B', false);
  const required = mkCourse('course-CS-401', 'CS-401', true);

  const staff1 = mkStaff('staff-el-1', 'Lecturer One');
  const staff2 = mkStaff('staff-el-2', 'Lecturer Two');
  const staff3 = mkStaff('staff-el-3', 'Lecturer Three');
  const staffRequired = mkStaff('staff-req', 'Required Lecturer');

  const assignment1 = mkAssignment('ta-el-1', elective1, staff1, sectionA);
  const assignment2 = mkAssignment('ta-el-2', elective2, staff2, sectionA);
  const assignment3 = mkAssignment('ta-el-3', elective3, staff3, sectionA);
  const assignmentRequired = mkAssignment('ta-req', required, staffRequired, sectionA);

  const courses = new Map([
    [elective1._id, elective1],
    [elective2._id, elective2],
    [elective3._id, elective3],
    [required._id, required],
  ]);
  const staffMap = new Map([
    [staff1._id, staff1],
    [staff2._id, staff2],
    [staff3._id, staff3],
    [staffRequired._id, staffRequired],
  ]);
  const sections = new Map([
    [sectionA._id, sectionA],
    [sectionB._id, sectionB],
  ]);

  const requirementFor = (courseRef: PublishCourseRef): CourseMeetingRequirementRef => ({
    _id: `cmr-${courseRef._id}`,
    courseId: courseRef._id,
    meetingType: 'LECTURE',
    sessionsPerWeek: 1,
    periodsPerSession: 1,
  });

  const buildContext = (
    schedules: AttemptScopedScheduleRow[],
    assignments: TeachingAssignmentRef[],
  ): PublishContext =>
    context({
      schedules,
      assignments,
      courses,
      staff: staffMap,
      sections,
      requirementsByCourse: new Map(
        assignments.map((a) => [a.courseId, [requirementFor(a.course)]]),
      ),
      scope: null,
      cohortMajorsBySection: new Map(),
      majorCodes: new Set(['CS', 'CST']),
    });

  const block = 'semester-5|section-A';

  // 1) Alternatives of ONE elective block sharing one room: not a conflict.
  const sameBlock = buildContext(
    [
      row({
        _id: 'sch-el-1',
        teachingAssignmentId: assignment1._id,
        courseCode: elective1.courseCode,
        staffIds: [staff1._id],
        roomId: 'room-M102',
        electiveGroup: block,
      }),
      row({
        _id: 'sch-el-2',
        teachingAssignmentId: assignment2._id,
        courseCode: elective2.courseCode,
        staffIds: [staff2._id],
        roomId: 'room-M102',
        electiveGroup: block,
      }),
      row({
        _id: 'sch-el-3',
        teachingAssignmentId: assignment3._id,
        courseCode: elective3.courseCode,
        staffIds: [staff3._id],
        roomId: 'room-M102',
        electiveGroup: block,
      }),
    ],
    [assignment1, assignment2, assignment3],
  );
  assertEqual(
    codes(sameBlock).includes('ROOM_CONFLICT'),
    false,
    'co-located alternatives of one elective block do not raise ROOM_CONFLICT',
  );
  assertEqual(
    validatePublish(sameBlock).ok,
    true,
    'co-located alternatives of one elective block publish cleanly',
  );

  // 2) Alternatives of DIFFERENT elective blocks in one room: real conflict.
  const differentBlocks = buildContext(
    [
      row({
        _id: 'sch-el-1',
        teachingAssignmentId: assignment1._id,
        courseCode: elective1.courseCode,
        staffIds: [staff1._id],
        roomId: 'room-M102',
        electiveGroup: block,
      }),
      row({
        _id: 'sch-el-2',
        teachingAssignmentId: assignment2._id,
        courseCode: elective2.courseCode,
        staffIds: [staff2._id],
        roomId: 'room-M102',
        electiveGroup: 'semester-5|section-B',
      }),
    ],
    [assignment1, assignment2],
  );
  assert(
    codes(differentBlocks).includes('ROOM_CONFLICT'),
    'different elective blocks sharing a room still raise ROOM_CONFLICT',
  );

  // 3) A required course sharing the room with an elective block: real conflict.
  const requiredClash = buildContext(
    [
      row({
        _id: 'sch-el-1',
        teachingAssignmentId: assignment1._id,
        courseCode: elective1.courseCode,
        staffIds: [staff1._id],
        roomId: 'room-M102',
        electiveGroup: block,
      }),
      row({
        _id: 'sch-req',
        teachingAssignmentId: assignmentRequired._id,
        courseCode: required.courseCode,
        staffIds: [staffRequired._id],
        roomId: 'room-M102',
        electiveGroup: null,
      }),
    ],
    [assignment1, assignmentRequired],
  );
  assert(
    codes(requiredClash).includes('ROOM_CONFLICT'),
    'a required course sharing the room with an elective still raises ROOM_CONFLICT',
  );

  // 4) Two required courses sharing a room: real conflict.
  const requiredPair = buildContext(
    [
      row({
        _id: 'sch-req',
        teachingAssignmentId: assignmentRequired._id,
        courseCode: required.courseCode,
        staffIds: [staffRequired._id],
        roomId: 'room-M102',
        electiveGroup: null,
      }),
      row({
        _id: 'sch-el-1',
        teachingAssignmentId: assignment1._id,
        courseCode: elective1.courseCode,
        staffIds: [staff1._id],
        roomId: 'room-M102',
        electiveGroup: block,
      }),
    ],
    [assignment1, assignmentRequired],
  );
  assert(
    codes(requiredPair).includes('ROOM_CONFLICT'),
    'two required courses sharing a room raise ROOM_CONFLICT',
  );

  // 5) Legacy rows without the block key still use the conservative fallback.
  const legacy = buildContext(
    [
      row({
        _id: 'sch-el-1',
        teachingAssignmentId: assignment1._id,
        courseCode: elective1.courseCode,
        staffIds: [staff1._id],
        roomId: 'room-M102',
        electiveGroup: null,
      }),
      row({
        _id: 'sch-el-2',
        teachingAssignmentId: assignment2._id,
        courseCode: elective2.courseCode,
        staffIds: [staff2._id],
        roomId: 'room-M102',
        electiveGroup: null,
      }),
    ],
    [assignment1, assignment2],
  );
  assertEqual(
    codes(legacy).includes('ROOM_CONFLICT'),
    false,
    'legacy rows without a block key keep the elective fallback exemption',
  );

  // 6) Same block, but different windows in the same room: not a conflict.
  const differentWindows = buildContext(
    [
      row({
        _id: 'sch-el-1',
        teachingAssignmentId: assignment1._id,
        courseCode: elective1.courseCode,
        staffIds: [staff1._id],
        roomId: 'room-M102',
        electiveGroup: block,
      }),
      row({
        _id: 'sch-el-2',
        teachingAssignmentId: assignment2._id,
        courseCode: elective2.courseCode,
        staffIds: [staff2._id],
        dayOfWeek: 2,
        roomId: 'room-M102',
        electiveGroup: block,
      }),
    ],
    [assignment1, assignment2],
  );
  assertEqual(
    codes(differentWindows).includes('ROOM_CONFLICT'),
    false,
    'alternatives of one block in different windows do not raise ROOM_CONFLICT',
  );

  // 7) Same block, different sections, same room: real room double-booking.
  const differentSections = buildContext(
    [
      row({
        _id: 'sch-el-1',
        teachingAssignmentId: assignment1._id,
        courseCode: elective1.courseCode,
        staffIds: [staff1._id],
        roomId: 'room-M102',
        electiveGroup: block,
      }),
      row({
        _id: 'sch-el-2',
        teachingAssignmentId: assignment2._id,
        courseCode: elective2.courseCode,
        staffIds: [staff2._id],
        sectionIds: [sectionB._id],
        sectionName: sectionB.sectionName,
        roomId: 'room-M102',
        electiveGroup: block,
      }),
    ],
    [assignment1, assignment2],
  );
  assert(
    codes(differentSections).includes('ROOM_CONFLICT'),
    'the same elective block in different sections sharing a room raises ROOM_CONFLICT',
  );

  // 8) Only one row carries the block key: it cannot be the same block, so the
  //    co-location is a real double booking (no heuristic fallback).
  const mixedKeys = buildContext(
    [
      row({
        _id: 'sch-el-1',
        teachingAssignmentId: assignment1._id,
        courseCode: elective1.courseCode,
        staffIds: [staff1._id],
        roomId: 'room-M102',
        electiveGroup: block,
      }),
      row({
        _id: 'sch-el-2',
        teachingAssignmentId: assignment2._id,
        courseCode: elective2.courseCode,
        staffIds: [staff2._id],
        roomId: 'room-M102',
        electiveGroup: null,
      }),
    ],
    [assignment1, assignment2],
  );
  assert(
    codes(mixedKeys).includes('ROOM_CONFLICT'),
    'a row with a block key sharing a room with a row without one raises ROOM_CONFLICT',
  );
}

// ---------------------------------------------------------------------------
// Semester-specific section policy tests
// ---------------------------------------------------------------------------

/**
 * Semesters 1-3 require sections A, B, C. CT is NOT required.
 * CST-1102 (semester-1, majorCode CST) should not generate CURRICULUM_GAP
 * for missing section-CT delivery.
 */
function semester1SectionPolicy(): void {
  const sectionA: SectionRef = { _id: 'section-A', sectionName: 'A' };
  const sectionB: SectionRef = { _id: 'section-B', sectionName: 'B' };
  const sectionC: SectionRef = { _id: 'section-C', sectionName: 'C' };
  const sectionCT: SectionRef = { _id: 'section-CT', sectionName: 'CT' };

  const cst1102: PublishCourseRef = {
    _id: 'course-CST-1102',
    courseCode: 'CST-1102',
    courseName: 'Principle of Information Technology',
    semesterId: 'semester-1',
    semesterNo: 1,
    unitId: 'unit-fcs',
    unitName: 'FCS',
    majorCode: 'CST',
    isRequired: true,
  };

  const cst1102AssignmentA: TeachingAssignmentRef = {
    ...assignment,
    _id: 'ta-cst1102-a',
    courseId: cst1102._id,
    course: cst1102,
    staffId: staff._id,
    staff,
    sectionId: sectionA._id,
    section: sectionA,
  };

  const cst1102AssignmentB: TeachingAssignmentRef = {
    ...assignment,
    _id: 'ta-cst1102-b',
    courseId: cst1102._id,
    course: cst1102,
    staffId: staff._id,
    staff,
    sectionId: sectionB._id,
    section: sectionB,
  };

  const cst1102AssignmentC: TeachingAssignmentRef = {
    ...assignment,
    _id: 'ta-cst1102-c',
    courseId: cst1102._id,
    course: cst1102,
    staffId: staff._id,
    staff,
    sectionId: sectionC._id,
    section: sectionC,
  };

  const rowA = row({
    _id: 'sch-cst1102-a',
    teachingAssignmentId: cst1102AssignmentA._id,
    sectionIds: [sectionA._id],
    sectionName: sectionA.sectionName,
  });
  const rowB = row({
    _id: 'sch-cst1102-b',
    teachingAssignmentId: cst1102AssignmentB._id,
    sectionIds: [sectionB._id],
    sectionName: sectionB.sectionName,
  });
  const rowC = row({
    _id: 'sch-cst1102-c',
    teachingAssignmentId: cst1102AssignmentC._id,
    sectionIds: [sectionC._id],
    sectionName: sectionC.sectionName,
  });

  // Scope includes CT but CT is NOT required for semester 1.
  // CST-1102 has deliveries in A, B, C but not CT - no gap should be reported.
  const complete = context({
    schedules: [rowA, rowB, rowC],
    assignments: [cst1102AssignmentA, cst1102AssignmentB, cst1102AssignmentC],
    courses: new Map([[cst1102._id, cst1102]]),
    staff: new Map([[staff._id, staff]]),
    sections: new Map([
      [sectionA._id, sectionA],
      [sectionB._id, sectionB],
      [sectionC._id, sectionC],
      [sectionCT._id, sectionCT],
    ]),
    scope: new Map([
      ['semester-1', new Set([sectionA._id, sectionB._id, sectionC._id, sectionCT._id])],
    ]),
    cohortMajorsBySection: new Map([
      [sectionA._id, new Set(['CST'])],
      [sectionB._id, new Set(['CST'])],
      [sectionC._id, new Set(['CST'])],
      [sectionCT._id, new Set(['CST'])],
    ]),
    requirementsByCourse: new Map(),
  });
  assertEqual(
    codes(complete).includes('CURRICULUM_GAP'),
    false,
    'Semester 1: missing CT does not cause CURRICULUM_GAP (CT not required)',
  );

  // Missing section A for semester 1 should cause CURRICULUM_GAP.
  const missingA = context({
    schedules: [rowB, rowC],
    assignments: [cst1102AssignmentB, cst1102AssignmentC],
    courses: new Map([[cst1102._id, cst1102]]),
    staff: new Map([[staff._id, staff]]),
    sections: new Map([
      [sectionA._id, sectionA],
      [sectionB._id, sectionB],
      [sectionC._id, sectionC],
    ]),
    scope: new Map([['semester-1', new Set([sectionB._id, sectionC._id])]]),
    cohortMajorsBySection: new Map([
      [sectionA._id, new Set(['CST'])],
      [sectionB._id, new Set(['CST'])],
      [sectionC._id, new Set(['CST'])],
    ]),
    requirementsByCourse: new Map(),
  });
  assert(
    codes(missingA).includes('CURRICULUM_GAP'),
    'Semester 1: missing required section A causes CURRICULUM_GAP',
  );
}

/**
 * Semesters 4-7 require sections A, B, CT.
 * CS-4115 (semester-4, majorCode CS) should generate CURRICULUM_GAP
 * for missing section-CT delivery.
 */
function semester4SectionPolicy(): void {
  const sectionA: SectionRef = { _id: 'section-A', sectionName: 'A' };
  const sectionB: SectionRef = { _id: 'section-B', sectionName: 'B' };
  const sectionCT: SectionRef = { _id: 'section-CT', sectionName: 'CT' };

  const cs4115: PublishCourseRef = {
    _id: 'course-CS-4115',
    courseCode: 'CS-4115',
    courseName: 'Advanced Artificial Intelligence',
    semesterId: 'semester-4',
    semesterNo: 4,
    unitId: 'unit-fcs',
    unitName: 'FCS',
    majorCode: 'CS',
    isRequired: true,
  };

  const cs4115AssignmentA: TeachingAssignmentRef = {
    ...assignment,
    _id: 'ta-cs4115-a',
    courseId: cs4115._id,
    course: cs4115,
    staffId: staff._id,
    staff,
    sectionId: sectionA._id,
    section: sectionA,
  };

  const cs4115AssignmentB: TeachingAssignmentRef = {
    ...assignment,
    _id: 'ta-cs4115-b',
    courseId: cs4115._id,
    course: cs4115,
    staffId: staff._id,
    staff,
    sectionId: sectionB._id,
    section: sectionB,
  };

  const rowA = row({
    _id: 'sch-cs4115-a',
    teachingAssignmentId: cs4115AssignmentA._id,
    sectionIds: [sectionA._id],
    sectionName: sectionA.sectionName,
  });
  const rowB = row({
    _id: 'sch-cs4115-b',
    teachingAssignmentId: cs4115AssignmentB._id,
    sectionIds: [sectionB._id],
    sectionName: sectionB.sectionName,
  });

  // Missing CT for semester 4 should cause CURRICULUM_GAP.
  const missingCT = context({
    schedules: [rowA, rowB],
    assignments: [cs4115AssignmentA, cs4115AssignmentB],
    courses: new Map([[cs4115._id, cs4115]]),
    staff: new Map([[staff._id, staff]]),
    sections: new Map([
      [sectionA._id, sectionA],
      [sectionB._id, sectionB],
      [sectionCT._id, sectionCT],
    ]),
    scope: new Map([
      ['semester-4', new Set([sectionA._id, sectionB._id, sectionCT._id])],
    ]),
    cohortMajorsBySection: new Map([
      [sectionA._id, new Set(['CS'])],
      [sectionB._id, new Set(['CS'])],
      [sectionCT._id, new Set(['CS'])],
    ]),
    requirementsByCourse: new Map(),
  });
  assert(
    codes(missingCT).includes('CURRICULUM_GAP'),
    'Semester 4: missing required section CT causes CURRICULUM_GAP',
  );

  // CT present for semester 4 should NOT cause CURRICULUM_GAP.
  const rowCT = row({
    _id: 'sch-cs4115-ct',
    teachingAssignmentId: cs4115AssignmentA._id,
    sectionIds: [sectionCT._id],
    sectionName: sectionCT.sectionName,
  });
  const complete = context({
    schedules: [rowA, rowB, rowCT],
    assignments: [cs4115AssignmentA, cs4115AssignmentB],
    courses: new Map([[cs4115._id, cs4115]]),
    staff: new Map([[staff._id, staff]]),
    sections: new Map([
      [sectionA._id, sectionA],
      [sectionB._id, sectionB],
      [sectionCT._id, sectionCT],
    ]),
    scope: new Map([
      ['semester-4', new Set([sectionA._id, sectionB._id, sectionCT._id])],
    ]),
    cohortMajorsBySection: new Map([
      [sectionA._id, new Set(['CS'])],
      [sectionB._id, new Set(['CS'])],
      [sectionCT._id, new Set(['CS'])],
    ]),
    requirementsByCourse: new Map(),
  });
  assertEqual(
    codes(complete).includes('CURRICULUM_GAP'),
    false,
    'Semester 4: CT present does not cause CURRICULUM_GAP',
  );
}

async function main(): Promise<void> {
  valid();
  statusAndAttempt();
  countAndHash();
  structure();
  scopeAndRooms();
  conflictsAndPeriods();
  curriculum();
  electiveBlockCoLocation();
  semester1SectionPolicy();
  semester4SectionPolicy();

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
}

void main();
