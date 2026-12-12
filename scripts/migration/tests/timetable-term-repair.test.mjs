// Pure offline tests for the clone timetable repair planner.
//
// These pin the two safety properties the repair depends on:
//   1. when the source generation term has one proven target term, the
//      schedule inherits that term (and the display fields are derived from
//      existing target records);
//   2. when the term is missing or ambiguous, no term is invented and no
//      write is proposed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTimetableRepairPlan } from '../repair-timetable-term.mjs';

const targetTerm = (over = {}) => ({
  _id: 'term-active',
  academicYear: 2026,
  startDate: '2025-09-01',
  endDate: '2026-08-31',
  status: 'ACTIVE',
  ...over,
});

const sourceGeneration = (over = {}) => ({
  _id: 'gen-1',
  termId: 'term-source-uuid',
  status: 'COMPLETED',
  generatedByStaffId: 'staff-STF001',
  createdAt: '2026-08-31T18:02:39.290Z',
  ...over,
});

const sourceAssignment = (over = {}) => ({
  _id: 'ta-1',
  courseId: 'course-CS-101',
  courseCode: 'CS-101',
  courseName: 'Intro',
  sectionId: 'section-A',
  sectionName: 'A',
  staffId: 'staff-STF001',
  staffNo: 'STF001',
  termId: 'term-active',
  ...over,
});

const sourceSchedule = (over = {}) => ({
  _id: 'sched-1',
  generationId: 'gen-1',
  termId: undefined,
  teachingAssignmentId: 'ta-1',
  teachingGroupId: null,
  scheduleType: 'COURSE',
  scheduleStatus: 'PENDING',
  dayOfWeek: 1,
  startSlotId: 'slot-1',
  endSlotId: 'slot-1',
  ...over,
});

const fixture = (over = {}) => ({
  targetTerms: [targetTerm()],
  generationSessions: [sourceGeneration()],
  classSchedules: [sourceSchedule()],
  teachingAssignments: [sourceAssignment()],
  teachingAssignmentGroups: [],
  courses: [{
    _id: 'course-CS-101',
    courseCode: 'CS-101',
    courseName: 'Intro',
    semesterNo: 1,
  }],
  sections: [{ _id: 'section-A', sectionName: 'A' }],
  staff: [{ _id: 'staff-STF001', staffNo: 'STF001', staffName: 'Daw Mya' }],
  timeSlots: [{ _id: 'slot-1', periodNo: 1, startTime: '09:00:00', endTime: '10:00:00' }],
  includeDisplayFields: true,
  ...over,
});

test('a schedule inherits the proven target term through its generation', () => {
  const plan = buildTimetableRepairPlan(fixture());
  assert.equal(plan.ok, true, plan.errors.join('; '));
  assert.equal(plan.targetTermId, 'term-active');
  assert.equal(plan.sourceTermId, 'term-source-uuid');
  assert.deepEqual(plan.generationUpdates, [{
    _id: 'gen-1',
    from: 'term-source-uuid',
    to: 'term-active',
  }]);
  assert.equal(plan.scheduleUpdates.length, 1);
  assert.equal(plan.scheduleUpdates[0].set.termId, 'term-active');
  assert.equal(plan.scheduleUpdates[0].set.courseCode, 'CS-101');
  assert.equal(plan.scheduleUpdates[0].set.courseName, 'Intro');
  assert.equal(plan.scheduleUpdates[0].set.sectionName, 'A');
  assert.deepEqual(plan.scheduleUpdates[0].set.sections, ['A']);
  assert.equal(plan.scheduleUpdates[0].set.staffName, 'Daw Mya');
  assert.deepEqual(plan.scheduleUpdates[0].set.staffNames, ['Daw Mya']);
  assert.equal(plan.scheduleUpdates[0].set.semesterNo, 1);
});

test('no target term means no proposed term and no proposed update', () => {
  const plan = buildTimetableRepairPlan(fixture({ targetTerms: [] }));
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join('; '), /exactly one target academicTerm/);
  assert.equal(plan.generationUpdates.length, 0);
  assert.equal(plan.scheduleUpdates.length, 0);
});

test('two target terms are ambiguous and produce no proposed update', () => {
  const plan = buildTimetableRepairPlan(fixture({
    targetTerms: [targetTerm(), targetTerm({ _id: 'term-other', academicYear: 2027 })],
  }));
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join('; '), /exactly one target academicTerm/);
  assert.equal(plan.generationUpdates.length, 0);
  assert.equal(plan.scheduleUpdates.length, 0);
});

test('two source generation terms are ambiguous and produce no proposed update', () => {
  const plan = buildTimetableRepairPlan(fixture({
    generationSessions: [
      sourceGeneration(),
      sourceGeneration({ _id: 'gen-2', termId: 'term-other-uuid' }),
    ],
  }));
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join('; '), /exactly one generationSession termId/);
  assert.equal(plan.generationUpdates.length, 0);
  assert.equal(plan.scheduleUpdates.length, 0);
});

test('a schedule without a resolvable generation is never assigned a term', () => {
  const plan = buildTimetableRepairPlan(fixture({
    classSchedules: [sourceSchedule({ generationId: 'gen-missing' })],
  }));
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join('; '), /missing generationSession gen-missing/);
  assert.equal(plan.scheduleUpdates.length, 0);
});

test('an existing different term is a conflict, not overwritten', () => {
  const plan = buildTimetableRepairPlan(fixture({
    classSchedules: [sourceSchedule({ termId: 'term-other' })],
  }));
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join('; '), /already has a different termId/);
  assert.equal(plan.scheduleUpdates.length, 0);
});

test('an existing different display value is a conflict, not overwritten', () => {
  const plan = buildTimetableRepairPlan(fixture({
    classSchedules: [sourceSchedule({ courseCode: 'WRONG-101' })],
  }));
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join('; '), /courseCode/);
  assert.equal(plan.scheduleUpdates.length, 0);
});

test('non-COURSE schedules get a term but no invented course fields', () => {
  const plan = buildTimetableRepairPlan(fixture({
    classSchedules: [sourceSchedule({
      teachingAssignmentId: null,
      teachingGroupId: null,
      scheduleType: 'LMS',
    })],
  }));
  assert.equal(plan.ok, true, plan.errors.join('; '));
  assert.equal(plan.scheduleUpdates.length, 1);
  assert.equal(plan.scheduleUpdates[0].set.termId, 'term-active');
  assert.equal(plan.scheduleUpdates[0].set.courseCode, undefined);
  assert.equal(plan.scheduleUpdates[0].set.courseName, undefined);
});

test('a group-owned schedule derives every member section and staff name', () => {
  const plan = buildTimetableRepairPlan(fixture({
    classSchedules: [sourceSchedule({
      teachingAssignmentId: null,
      teachingGroupId: 'group-1',
    })],
    teachingAssignments: [
      sourceAssignment({ _id: 'ta-1', sectionId: 'section-A', staffId: 'staff-STF001' }),
      sourceAssignment({
        _id: 'ta-2',
        sectionId: 'section-B',
        staffId: 'staff-STF002',
        courseId: 'course-CS-101',
        courseCode: 'CS-101',
      }),
    ],
    teachingAssignmentGroups: [{
      _id: 'group-1',
      termId: 'term-source-uuid',
      members: ['ta-1', 'ta-2'],
    }],
    sections: [
      { _id: 'section-A', sectionName: 'A' },
      { _id: 'section-B', sectionName: 'B' },
    ],
    staff: [
      { _id: 'staff-STF001', staffNo: 'STF001', staffName: 'Daw Mya' },
      { _id: 'staff-STF002', staffNo: 'STF002', staffName: 'U Aung' },
    ],
  }));
  assert.equal(plan.ok, true, plan.errors.join('; '));
  assert.deepEqual(plan.scheduleUpdates[0].set.sections, ['A', 'B']);
  assert.deepEqual(plan.scheduleUpdates[0].set.staffNames, ['Daw Mya', 'U Aung']);
  assert.equal(plan.scheduleUpdates[0].set.sectionName, null);
  assert.equal(plan.scheduleUpdates[0].set.staffName, null);
});
