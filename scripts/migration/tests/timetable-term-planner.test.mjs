// Offline regression tests for the P5 timetable term resolver.
//
// The migration planner must copy the target term from the generation session
// onto the class schedule. If the source term does not resolve, it must DEFER;
// it must never fall back to a UI default or invent a term.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRelationshipMaps,
  buildTargetIndex,
  OUTCOME,
  planClassSchedules,
  planGenerationSessions,
} from '../reconcile.mjs';

const emptySource = () => ({
  roles: [], positions: [], semesters: [], sections: [], majors: [], exam_types: [],
  academic_terms: [], organizational_units: [], users: [], staff: [], students: [],
  courses: [], staff_position_assignments: [], course_meeting_requirements: [],
  teaching_assignments: [], teaching_assignment_groups: [], teaching_assignment_group_members: [],
  time_slots: [], generation_sessions: [], class_schedules: [], class_sessions: [],
  attendance: [], timetable_lobbies: [],
});

const emptyTarget = () => ({
  roles: [], positions: [], semesters: [], sections: [], majors: [], examTypes: [],
  academicTerms: [], organizationalUnits: [], users: [], staff: [], students: [],
  courses: [], staffPositionAssignments: [], courseMeetingRequirements: [],
  teachingAssignments: [], teachingAssignmentGroups: [],
  timeSlots: [], generationSessions: [], classSchedules: [], classSessions: [],
  attendance: [], timetableLobbies: [],
});

const source = (over = {}) => ({
  ...emptySource(),
  academic_terms: [{
    term_id: 'term-src',
    academic_year: '2025-2026',
    start_date: '2025-09-01',
    end_date: '2026-08-31',
    status: 'ACTIVE',
  }],
  semesters: [{ semester_id: 'sem-1', semester_no: 1 }],
  sections: [{ section_id: 'sec-A', section_name: 'A' }],
  courses: [{
    course_id: 'course-1',
    course_code: 'CS-101',
    course_name: 'Intro',
    semester_id: 'sem-1',
  }],
  staff: [{ staff_id: 'staff-1', staff_no: 'STF001', staff_name: 'Daw Mya' }],
  teaching_assignments: [{
    assignment_id: 'ta-src-1',
    course_id: 'course-1',
    section_id: 'sec-A',
    staff_id: 'staff-1',
    term_id: 'term-src',
    assignment_status: 'ACTIVE',
  }],
  time_slots: [{ slot_id: 'slot-src-1', period_no: 1, start_time: '09:00:00', end_time: '10:00:00' }],
  generation_sessions: [{
    generation_id: 'gen-1',
    term_id: 'term-src',
    generated_by_staff_id: 'staff-1',
    status: 'COMPLETED',
    scope_json: null,
  }],
  class_schedules: [{
    schedule_id: 'sched-1',
    generation_id: 'gen-1',
    teaching_assignment_id: 'ta-src-1',
    teaching_group_id: null,
    day_of_week: 1,
    start_slot_id: 'slot-src-1',
    end_slot_id: 'slot-src-1',
    schedule_status: 'PENDING',
    schedule_type: 'COURSE',
    meeting_type: 'LECTURE',
    created_at: null,
  }],
  ...over,
});

const target = (over = {}) => ({
  ...emptyTarget(),
  academicTerms: [{
    _id: 'term-active',
    academicYear: 2026,
    startDate: '2025-09-01',
    endDate: '2026-08-31',
    status: 'ACTIVE',
  }],
  timeSlots: [{ _id: 'slot-1', periodNo: 1, startTime: '09:00:00', endTime: '10:00:00' }],
  ...over,
});

test('a class schedule inherits the target term through its generation session', () => {
  const src = source();
  const tgt = target();
  const index = buildTargetIndex(tgt);
  const rel = buildRelationshipMaps(src, index);

  const generations = planGenerationSessions(src, index, rel);
  assert.equal(generations.length, 1);
  assert.equal(generations[0].outcome, OUTCOME.INSERT);
  assert.equal(generations[0].doc.termId, 'term-active');

  const schedules = planClassSchedules(src, index, rel);
  assert.equal(schedules.length, 1);
  assert.equal(schedules[0].outcome, OUTCOME.INSERT);
  assert.equal(schedules[0].doc.termId, 'term-active');
  assert.equal(schedules[0].doc.courseCode, 'CS-101');
  assert.equal(schedules[0].doc.courseName, 'Intro');
  assert.equal(schedules[0].doc.sectionName, 'A');
  assert.deepEqual(schedules[0].doc.sections, ['A']);
  assert.equal(schedules[0].doc.staffName, 'Daw Mya');
  assert.deepEqual(schedules[0].doc.staffNames, ['Daw Mya']);
  assert.equal(schedules[0].doc.semesterNo, 1);
});

test('an unresolved source term defers a schedule and never invents a term', () => {
  const src = source({ academic_terms: [] });
  const tgt = target();
  const index = buildTargetIndex(tgt);
  const rel = buildRelationshipMaps(src, index);

  const generations = planGenerationSessions(src, index, rel);
  assert.equal(generations[0].outcome, OUTCOME.DEFER);
  assert.equal(generations[0].doc, null);

  const schedules = planClassSchedules(src, index, rel);
  assert.equal(schedules.length, 1);
  assert.equal(schedules[0].outcome, OUTCOME.DEFER);
  assert.equal(schedules[0].doc, null);
  assert.match(schedules[0].reason, /term does not resolve/);
});

test('a schedule whose generation does not resolve defers without a term', () => {
  const base = source();
  const src = source({
    class_schedules: [{
      ...base.class_schedules[0],
      schedule_id: 'sched-missing-gen',
      generation_id: 'gen-missing',
    }],
  });
  const tgt = target();
  const index = buildTargetIndex(tgt);
  const rel = buildRelationshipMaps(src, index);

  const schedules = planClassSchedules(src, index, rel);
  assert.equal(schedules.length, 1);
  assert.equal(schedules[0].outcome, OUTCOME.DEFER);
  assert.equal(schedules[0].doc, null);
  assert.match(schedules[0].reason, /generation session that does not resolve/);
});
