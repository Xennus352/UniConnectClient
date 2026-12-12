// lib/generation/schedule-validation.test.ts
//
// Pure unit tests for the conflict-classification module. No DB access.
// Run with: node --experimental-transform-types lib/generation/schedule-validation.test.ts

import {
  validateMove,
  validateBlockSwap,
  validateCellSwap,
  hardConflicts,
  softConflicts,
  type RowLike,
} from './schedule-validation.ts';

let passes = 0;
let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) passes++;
  else {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
}
function assertEqual<T>(actual: T, expected: T, msg: string): void {
  assert(Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected), `${msg} (actual=${JSON.stringify(actual)}, expected=${JSON.stringify(expected)})`);
}

const row = (id: string, day: number, p1: number, p2 = p1, extra: Partial<RowLike> = {}): RowLike => ({
  scheduleId: id,
  generationAttemptId: 'attempt-1',
  scheduleStatus: 'PENDING',
  scheduleType: 'COURSE',
  courseCode: 'X-1000',
  semesterNo: 1,
  dayOfWeek: day,
  startPeriodNo: p1,
  endPeriodNo: p2,
  sections: ['A'],
  sectionIds: ['section-A'],
  sectionName: 'A',
  staffIds: ['staff-1'],
  staffNames: ['Daw Lecturer'],
  staffName: 'Daw Lecturer',
  teachingAssignmentId: `ta-${id}`,
  ...extra,
});

const baseOthers = (): RowLike[] => [
  row('other-1', 1, 3, 4, { staffIds: ['staff-9'], sections: ['B'], sectionName: 'B', sectionIds: ['section-B'], courseCode: 'Y-2000' }),
];

// ---------- MOVE: happy path ----------
{
  const candidate = row('cand-1', 2, 1, 2);
  const conflicts = validateMove(candidate, baseOthers(), new Map());
  assertEqual(hardConflicts(conflicts).length, 0, 'clean move produces no hard conflicts');
  assertEqual(conflicts.length, 0, 'clean move produces no conflicts at all');
}

// ---------- MOVE: lecturer clash (same lecturer) ----------
{
  const candidate = row('cand-1', 1, 3, 4); // staff-1 both
  const conflicts = validateMove(candidate, [row('occupied-1', 1, 2, 3, {})], new Map());
  assert(hardConflicts(conflicts).some((c) => c.code === 'LECTURER_CLASH'), 'lecturer clash is detected');
  assert(hardConflicts(conflicts)[0]?.forceable === false, 'lecturer clash is never forceable');
}

// ---------- MOVE: different lecturer, same cell -> section overlap only ----------
{
  // candidate staff-1, other staff-9 -> no lecturer clash; same section -> section overlap
  const candidate = row('cand-1', 1, 2, 2);
  const conflicts = validateMove(candidate, [row('occupied-1', 1, 2, 2, { staffIds: ['staff-9'], staffNames: ['Other Lecturer'] })], new Map());
  assert(hardConflicts(conflicts).some((c) => c.code === 'SECTION_OVERLAP'), 'section overlap detected');
  assertEqual(hardConflicts(conflicts).filter((c) => c.code === 'LECTURER_CLASH').length, 0, 'no lecturer clash when staff differ');
}

// ---------- MOVE: RULE 13 same assignment/group per day ----------
{
  const candidate = row('cand-1', 1, 1, 1, { teachingAssignmentId: 'ta-1' });
  const others = [row('occupied-1', 1, 3, 3, { staffIds: ['staff-99'], teachingAssignmentId: 'ta-1', sections: ['B'], sectionIds: ['section-B'], sectionName: 'B' })];
  const conflicts = validateMove(candidate, others, new Map());
  assert(hardConflicts(conflicts).some((c) => c.code === 'RULE_13'), 'rule 13 detected');
}

// ---------- MOVE: same course same day same section ----------
{
  const candidate = row('cand-1', 1, 1, 1, { courseCode: 'Z-3000' });
  const others = [row('occupied-1', 1, 5, 5, { courseCode: 'Z-3000', staffIds: ['staff-42'], teachingAssignmentId: 'ta-other' })];
  const conflicts = validateMove(candidate, others, new Map());
  assert(hardConflicts(conflicts).some((c) => c.code === 'SAME_COURSE_SAME_DAY'), 'same course per day detected');
}

// ---------- MOVE: same course same day DIFFERENT section -> not blocked ----------
{
  const candidate = row('cand-1', 1, 1, 1, { courseCode: 'Z-3000' });
  const others = [row('occupied-1', 1, 1, 1, { courseCode: 'Z-3000', staffIds: ['staff-42'], sections: ['C'], sectionIds: ['section-C'], sectionName: 'C', teachingAssignmentId: 'ta-other' })];
  const conflicts = validateMove(candidate, others, new Map());
  assertEqual(hardConflicts(conflicts).filter((c) => c.code === 'SAME_COURSE_SAME_DAY').length, 0, 'same course in different section is allowed');
}

// ---------- MOVE: elective co-location identical window OK, partial overlap refused ----------
{
  const isRequired = new Map<string, boolean>([
    ['ELE-1', false],
    ['ELE-2', false],
    ['ATD-1', true],
  ]);
  // identical window, different lecturer -> allowed
  const identical = [row('cand-1', 1, 2, 2, { courseCode: 'ELE-1' }), row('other-1', 1, 2, 2, { courseCode: 'ELE-2', staffIds: ['staff-9'], teachingAssignmentId: 'ta-other' })];
  const ok = validateMove(identical[0], [identical[1]], isRequired);
  assertEqual(hardConflicts(ok).filter((c) => c.code === 'ELECTIVE_CO_LOCATION').length, 0, 'identical window electives may co-locate');
  // partial overlap -> refused
  const partial = [row('cand-1', 1, 2, 3, { courseCode: 'ELE-1' }), row('other-1', 1, 3, 3, { courseCode: 'ELE-2', staffIds: ['staff-9'], teachingAssignmentId: 'ta-other' })];
  const bad = validateMove(partial[0], [partial[1]], isRequired);
  assert(hardConflicts(bad).some((c) => c.code === 'ELECTIVE_CO_LOCATION'), 'partial overlap electives refused');
  // same lecturer identical window -> refused
  const sameStaff = [row('cand-1', 1, 2, 2, { courseCode: 'ELE-1' }), row('other-1', 1, 2, 2, { courseCode: 'ELE-2', teachingAssignmentId: 'ta-other' })];
  const clash = validateMove(sameStaff[0], [sameStaff[1]], isRequired);
  assert(hardConflicts(clash).some((c) => c.code === 'ELECTIVE_CO_LOCATION'), 'same lecturer identical window refused');
}

// ---------- MOVE: special block cannot land on COURSE ----------
{
  const cand = row('cand-1', 1, 2, 2, { scheduleType: 'ASSIGNMENT', courseCode: undefined, staffIds: [] });
  const conflicts = validateMove(cand, [row('occupied-1', 1, 2, 2, { staffIds: ['staff-42'], teachingAssignmentId: 'ta-other' })], new Map());
  assert(hardConflicts(conflicts).some((c) => c.code === 'SPECIAL_BLOCK_OVER_COURSE'), 'assignment over COURSE refused as hard');
}

// ---------- BLOCK SWAP: lecturer clash is hard ----------
// Candidate is passed AT its destination placement (the service places it first).
{
  const cand = row('cand-1', 2, 1, 1); // placed at target cell (day 2, P1)
  const partner = row('partner-1', 1, 1, 1, { staffIds: ['staff-9'], courseCode: 'P-1' });
  const others = [row('other-1', 2, 1, 1, { staffIds: ['staff-1'], teachingAssignmentId: 'ta-x', sections: ['B'], sectionIds: ['section-B'], sectionName: 'B' })];
  const conflicts = validateBlockSwap(cand, partner, others);
  assert(hardConflicts(conflicts).some((c) => c.code === 'LECTURER_CLASH'), 'block swap lecturer clash is hard');
}

// ---------- BLOCK SWAP: special block soft conflict ----------
{
  const cand = row('cand-1', 2, 1, 1, { scheduleType: 'ASSIGNMENT', courseCode: undefined, staffIds: [] }); // placed at target cell
  const partner = row('partner-1', 1, 1, 1, { staffIds: ['staff-9'], courseCode: 'P-1' });
  const others = [row('other-1', 2, 1, 1, { staffIds: ['staff-7'], teachingAssignmentId: 'ta-x' })];
  const conflicts = validateBlockSwap(cand, partner, others);
  assert(softConflicts(conflicts).some((c) => c.code === 'SPECIAL_BLOCK_OVER_COURSE'), 'special block over COURSE is soft/forceable in block swap');
  assertEqual(hardConflicts(conflicts).length, 0, 'special block over COURSE is not hard');
}

// ---------- CELL SWAP: lecturer conflicts are soft ----------
{
  const cand = row('cand-1', 1, 2, 2);
  const others = [row('occupied-1', 1, 2, 2, { staffIds: ['staff-1'], teachingAssignmentId: 'ta-x' })];
  const conflicts = validateCellSwap(cand, others, new Set(['cand-1']));
  assert(softConflicts(conflicts).some((c) => c.code === 'LECTURER_CLASH'), 'cell swap lecturer clash is soft');
  assertEqual(hardConflicts(conflicts).length, 0, 'cell swap lecturer clash is not hard');
}

console.log(`\n${passes} passed, ${failures} failed`);
process.exitCode = failures === 0 ? 0 : 1;
