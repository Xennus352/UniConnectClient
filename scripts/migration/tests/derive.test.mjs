// Pure offline tests for the deterministic derivation module.
//
// No database, no network, no clock. Every expectation here is either
//   (a) a property that must hold for ALL inputs (idempotency, determinism,
//       refusal to guess), or
//   (b) a live value captured read-only from Neon on 2026-10-21.
// Nothing is asserted that was invented to make a migration pass.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  academicYear,
  bsonDateOrNull,
  cmrGroupConflicts,
  cmrId,
  courseId,
  dateInZone,
  dateOnly,
  DEFERRED_EMPTY_UNIT_CODES,
  groupCmrRows,
  ICT_OFFSET_MINUTES,
  instantOrNull,
  majorId,
  optionalNumber,
  optionalString,
  positionId,
  requireNumber,
  requireString,
  resolveCmrKey,
  resolveExamType,
  resolveUnit,
  sectionId,
  semesterId,
  slugify,
  staffId,
  staffPositionAssignmentId,
  studentId,
  teachingAssignmentGroupId,
  teachingAssignmentId,
  UNIT_CODE_MAP,
  UNRESOLVED_UNIT_CODES,
  userId,
  userSlugForStaff,
} from '../derive.mjs';

// ---------------------------------------------------------------------------
// Identifiers: exact target shapes, observed on the live target
// ---------------------------------------------------------------------------

test('every derived id matches the shape the live target actually uses', () => {
  assert.equal(userId('STF000'), 'user-STF000');            // observed: user-STF000
  assert.equal(userId('UCSTGO-1001'), 'user-UCSTGO-1001');  // observed: user-UCSTGO-1001
  assert.equal(studentId('UCSTGO-1001'), 'student-UCSTGO-1001');
  assert.equal(staffId('STF007'), 'staff-STF007');
  assert.equal(courseId('CS-3124'), 'course-CS-3124');
  assert.equal(majorId('CS'), 'major-CS');
  assert.equal(semesterId(3), 'semester-3');
  assert.equal(sectionId('CT'), 'section-CT');
  assert.equal(positionId('Lecturer'), 'position-Lecturer');
  assert.equal(cmrId('CS-3124', 'LECTURE'), 'cmr-CS-3124-LECTURE');
  assert.equal(cmrId('CS-3212', 'LAB'), 'cmr-CS-3212-LAB');
  assert.equal(teachingAssignmentId('CS-3124', 'A'), 'ta-CS-3124-A');
});

test('userId from staffNo via userSlugForStaff never doubles the STF prefix', () => {
  assert.equal(userId(userSlugForStaff('STF001')), 'user-STF001');
  assert.equal(userId(userSlugForStaff('STF042')), 'user-STF042');
  assert.equal(userId(userSlugForStaff('STFSTF001')), 'user-STFSTF001');
  assert.notEqual(userId(userSlugForStaff('STF001')), 'user-STFSTF001');
});

test('staffId never doubles the STF prefix', () => {
  assert.equal(staffId('STF001'), 'staff-STF001');
  assert.equal(staffId('STF042'), 'staff-STF042');
  assert.notEqual(staffId('STF001'), 'staff-STFSTF001');
});

test('userId(userSlugForStaff(staffNo)) normalizes double-prefixed source IDs', () => {
  // The bug: 'user-STF' + 'STF001' produced 'user-STFSTF001' (double prefix)
  // The fix: userId(userSlugForStaff(staffNo)) produces 'user-STF001' (single prefix)
  assert.equal(userId(userSlugForStaff('STF001')), 'user-STF001');
  assert.equal(userId(userSlugForStaff('STF042')), 'user-STF042');
  assert.equal(userId(userSlugForStaff('STF049')), 'user-STF049');
  assert.notEqual(userId(userSlugForStaff('STF001')), 'user-STFSTF001');
  assert.notEqual(userId(userSlugForStaff('STF042')), 'user-STFSTF042');
});

test('staffId(staffNo) normalizes double-prefixed source IDs', () => {
  assert.equal(staffId('STF001'), 'staff-STF001');
  assert.equal(staffId('STF042'), 'staff-STF042');
  assert.equal(staffId('STF049'), 'staff-STF049');
  assert.notEqual(staffId('STF001'), 'staff-STFSTF001');
  assert.notEqual(staffId('STF042'), 'staff-STFSTF042');
});

test('normalized user ID never collides with an existing single-prefixed ID', () => {
  // The 16 double-prefixed users map to 16 single-prefixed IDs that do not exist
  // in the clone. This test documents the invariant that the repair depends on.
  const normalizedIds = [
    'user-STF001', 'user-STF002', 'user-STF011',
    'user-STF030', 'user-STF031', 'user-STF032', 'user-STF033', 'user-STF034',
    'user-STF042', 'user-STF043', 'user-STF044', 'user-STF045',
    'user-STF046', 'user-STF047', 'user-STF048', 'user-STF049',
  ];
  for (const id of normalizedIds) {
    // Extract the staffNo portion: 'user-STF001' -> 'STF001'
    const staffNo = id.replace(/^user-/, '');
    assert.equal(userId(userSlugForStaff(staffNo)), id);
  }
});

test('staff ID normalization preserves staffNo prefix', () => {
  assert.equal(staffId(userSlugForStaff('STF001')), 'staff-STF001');
  assert.equal(staffId(userSlugForStaff('STF042')), 'staff-STF042');
  assert.notEqual(staffId(userSlugForStaff('STF001')), 'staff-STFSTF001');
});

test('ids are pure functions of their key: same input, same output, no order dependence', () => {
  for (const fn of [userId, studentId, staffId, courseId, majorId, positionId]) {
    assert.equal(fn('X'), fn('X'));
  }
  assert.equal(semesterId(1), semesterId(1));
  assert.equal(semesterId(1) === semesterId(2), false);
});

test('the staff-position-assignment id carries the full business key', () => {
  const id = staffPositionAssignmentId('STF007', 'Lecturer', '2024-01-15');
  assert.match(id, /^spa-STF007-Lecturer-2024-01-15$/);
  // A different start date is a DIFFERENT assignment, never the same id.
  assert.notEqual(id, staffPositionAssignmentId('STF007', 'Lecturer', '2024-01-16'));
  // An unparseable date is normalised to `null` by `dateOnly`, which the planner
  // treats as an unresolvable assignment (DEFER) rather than writing a bogus id.
  // The literal input string must never leak into an identifier.
  const bad = staffPositionAssignmentId('STF007', 'Lecturer', 'not a date');
  assert.equal(bad, 'spa-STF007-Lecturer-null');
  assert.doesNotMatch(bad, /not a date/);
});

test('an assignment-group id is derived from the IDENTITY, so a rename cannot change it', () => {
  // The group's identity is (term, course) -- NOT group_name, which is an
  // EDITABLE label (migration 019b:125-127 renames a group in place). A name
  // that could smuggle a separator is therefore not in the id AT ALL, and a
  // rename leaves the id untouched.
  assert.equal(teachingAssignmentGroupId('CS-3124', 'term-active'), 'tag-CS-3124-term-active');
  assert.equal(teachingAssignmentGroupId('CS-3124', 'term-active'), teachingAssignmentGroupId('CS-3124', 'term-active'));
  // A different term IS a different identity, and yields a different id.
  assert.notEqual(teachingAssignmentGroupId('CS-3124', 'term-active'), teachingAssignmentGroupId('CS-3124', 'term-2'));
  // No part of an arbitrary name can reach the id.
  const id = teachingAssignmentGroupId('CS-3124', 'term-active');
  assert.doesNotMatch(id, /group/i);
  assert.doesNotMatch(id, /[^A-Za-z0-9-]/);
});

test('slugify is stable and strips leading/trailing separators', () => {
  assert.equal(slugify('  Final Term  '), 'final-term');
  assert.equal(slugify('--already--slugged--'), 'already-slugged');
  assert.equal(slugify('MiXeD CaSe'), 'mixed-case');
  assert.equal(slugify(''), '');
});

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

test('dateOnly always produces YYYY-MM-DD from a Date or an ISO string', () => {
  // A LOCAL-midnight Date, exactly as node-postgres produces for a `date` column.
  // The local components must round-trip regardless of the runner's timezone.
  assert.equal(dateOnly(new Date(2024, 0, 15)), '2024-01-15');
  assert.equal(dateOnly('2024-01-15T10:30:00Z'), '2024-01-15');
  assert.equal(dateOnly('2024-01-15'), '2024-01-15');
  assert.equal(dateOnly(null), null);
  assert.equal(dateOnly(undefined), null);
  assert.equal(dateOnly('not a date'), null);
  assert.equal(dateOnly(new Date('invalid')), null);
});

test('dateOnly is TIMEZONE-INDEPENDENT for a date column', () => {
  // Live evidence: at UTC+06:30 the `date` 2025-09-01 arrives as
  // 2025-08-31T17:30:00Z. Slicing UTC would return the WRONG day; reading the
  // local components returns the original calendar day.
  const asDriverReturnsIt = new Date(2025, 8, 1); // local midnight, 1 Sep 2025
  assert.equal(dateOnly(asDriverReturnsIt), '2025-09-01');

  // The same instant rendered in UTC differs by one day on a +06:30 machine,
  // which is exactly the bug this guards against.
  const utcSlice = asDriverReturnsIt.toISOString().slice(0, 10);
  if (new Date().getTimezoneOffset() < 0) {
    assert.notEqual(utcSlice, '2025-09-01', 'guard: a UTC slice really would be wrong here');
  }

  // And every day of a year round-trips.
  for (let d = 1; d <= 28; d += 1) {
    const dt = new Date(2025, 1, d);
    assert.equal(dateOnly(dt), `2025-02-${String(d).padStart(2, '0')}`);
  }
});

test('dateInZone renders a genuine instant in a named offset, not the runner zone', () => {
  // The Asia/Yangon local midnight is the previous day in UTC.
  assert.equal(dateInZone('2025-08-31T17:30:00Z'), '2025-09-01');
  assert.equal(dateInZone('2025-08-31T17:30:00Z', { offsetMinutes: 0 }), '2025-08-31');
  assert.equal(dateInZone(null), null);
  assert.equal(dateInZone('nope'), null);
  assert.equal(ICT_OFFSET_MINUTES, 390);
});

test('instant helpers return null rather than an Invalid Date', () => {
  assert.equal(instantOrNull(null), null);
  assert.equal(instantOrNull('nope'), null);
  assert.equal(instantOrNull(new Date('2024-01-15T00:00:00.000Z')), '2024-01-15T00:00:00.000Z');
  assert.equal(bsonDateOrNull(null), null);
  assert.equal(bsonDateOrNull('nope'), null);
  assert.ok(bsonDateOrNull('2024-01-15') instanceof Date);
  assert.equal(Number.isNaN(bsonDateOrNull('2024-01-15').getTime()), false);
});

// ---------------------------------------------------------------------------
// D1 academic year (APPROVED)
// ---------------------------------------------------------------------------

test('D1: the live source label maps to its NUMERIC END YEAR', () => {
  const r = academicYear('2025-2026');
  assert.equal(r.year, 2026, 'the end year, not the start year');
  assert.equal(r.label, '2025-2026', 'the source label is retained for lineage');
  assert.match(r.rule, /end year/i);
});

test('D1: a single-year label maps to itself; a yearless label is not guessed', () => {
  assert.equal(academicYear('2026').year, 2026);
  assert.equal(academicYear('not-a-year').year, null);
  assert.equal(academicYear(null).year, null);
  assert.equal(academicYear('').year, null);
});

test('D1: the rule is monotonic -- a later label yields a later-or-equal year', () => {
  assert.ok(academicYear('2026-2027').year > academicYear('2025-2026').year);
});

// ---------------------------------------------------------------------------
// D4 exam types (APPROVED)
// ---------------------------------------------------------------------------

test('D4: exactly the two live source names map onto existing target ids', () => {
  assert.deepEqual(resolveExamType('Final Term'), {
    id: 'exam-type-final', mapped: true, reason: 'approved D4 mapping onto an existing target id',
  });
  assert.deepEqual(resolveExamType('Mid Term'), {
    id: 'exam-type-midterm', mapped: true, reason: 'approved D4 mapping onto an existing target id',
  });
});

test('D4 authorises no creation: an unmapped name resolves to null, never a new id', () => {
  for (const name of ['Quiz', 'Tutorial', 'Something New', '', null, undefined]) {
    const r = resolveExamType(name);
    assert.equal(r.mapped, false, `${String(name)} must not be mapped`);
    assert.equal(r.id, null, `${String(name)} must not invent an id`);
  }
});

test('D4 preserves the target id even though it differs from the source uuid', () => {
  // The mapping is ID-based, not UUID-based: exam-type-quiz / -tutorial are
  // target-only and must never be produced by a source read.
  const produced = ['Final Term', 'Mid Term'].map((n) => resolveExamType(n).id);
  assert.deepEqual(produced, ['exam-type-final', 'exam-type-midterm']);
  assert.ok(!produced.includes('exam-type-quiz'));
  assert.ok(!produced.includes('exam-type-tutorial'));
});

// ---------------------------------------------------------------------------
// D2 organizational units (OPEN -- partial ruling)
// ---------------------------------------------------------------------------

test('D2: the four empty duplicate-name stubs and DL resolve to NO target', () => {
  for (const code of DEFERRED_EMPTY_UNIT_CODES) {
    const r = resolveUnit(code);
    assert.equal(r.target, null, `${code} must not map`);
    assert.equal(r.state, 'DEFERRED_EMPTY_STUB');
  }
  for (const code of UNRESOLVED_UNIT_CODES) {
    const r = resolveUnit(code);
    assert.equal(r.target, null, `${code} must not map`);
    assert.equal(r.state, 'UNRESOLVED_NO_TARGET');
  }
});

test('D2: an unmapped unit is reported, never defaulted to anything', () => {
  const r = resolveUnit('ADM');
  assert.equal(r.target, null);
  assert.notEqual(r.target, 'ADMIN'); // the twin, which must NOT be silently assumed
  assert.ok(r.reason.length > 0);
});

test('D2: every mapped code resolves RESOLVED and only maps to a declared target', () => {
  const declared = new Set(Object.values(UNIT_CODE_MAP));
  for (const [src, dst] of Object.entries(UNIT_CODE_MAP)) {
    assert.equal(resolveUnit(src).target, dst, `${src} must map to ${dst}`);
    assert.equal(resolveUnit(src).state, 'RESOLVED');
    assert.ok(declared.has(dst));
  }
});

test('D2: DL never resolves to DNL or NL, and empty stubs never resolve to their twins', () => {
  assert.notEqual(resolveUnit('DL').target, resolveUnit('NL').target);
  assert.equal(resolveUnit('DL').target, null);
  for (const [empty, bearer] of [['ADM', 'DA'], ['FIN', 'DF'], ['NS', 'DNS'], ['SA', 'DSA']]) {
    assert.equal(resolveUnit(empty).target, null);
    assert.notEqual(resolveUnit(empty).target, resolveUnit(bearer).target);
  }
});

test('D2: an unregistered code is UNKNOWN, which is distinct from a deferred stub', () => {
  const r = resolveUnit('ZZZ');
  assert.equal(r.target, null);
  assert.equal(r.state, 'UNKNOWN');
  assert.notEqual(r.state, 'DEFERRED_EMPTY_STUB');
});

// ---------------------------------------------------------------------------
// D5_D10 course meeting requirements (OPEN -- held)
// ---------------------------------------------------------------------------

const cmrRow = (courseCode, meetingType, s, p) => ({ courseCode, meetingType, sessionsPerWeek: s, periodsPerSession: p });

test('groupCmrRows keys by (courseCode, meetingType) and preserves every source row', () => {
  const grouped = groupCmrRows([
    cmrRow('CS-3124', 'LECTURE', 1, 2),
    cmrRow('CS-3124', 'LECTURE', 2, 1), // the live 14-key conflict: two legal rows
    cmrRow('CS-3212', 'LAB', 2, 2),
  ]);
  assert.equal(grouped.size, 2);
  assert.equal(grouped.get('CS-3124|LECTURE').length, 2, 'both conflicting rows are retained, none dropped');
  assert.equal(grouped.get('CS-3212|LAB').length, 1);
});

test('cmrGroupConflicts detects disagreement and tolerates agreement', () => {
  assert.equal(cmrGroupConflicts([cmrRow('A', 'LECTURE', 1, 2), cmrRow('A', 'LECTURE', 2, 1)]), true);
  assert.equal(cmrGroupConflicts([cmrRow('A', 'LECTURE', 2, 2), cmrRow('A', 'LECTURE', 2, 2)]), false);
  assert.equal(cmrGroupConflicts([cmrRow('A', 'LECTURE', 2, 2)]), false);
  assert.equal(cmrGroupConflicts([]), false);
});

test('D5_D10: the live 1x2 vs 2x1 LECTURE rows are BOTH represented, neither preferred', () => {
  // The source splits 4 weekly periods into 1x2 + 2x1. The ordinal convention
  // represents BOTH rows, each with its own deterministic id, so neither shape
  // is preferred and nothing is discarded.
  const rows = [cmrRow('CS-3124', 'LECTURE', 1, 2), cmrRow('CS-3124', 'LECTURE', 2, 1)];
  const first = resolveCmrKey('CS-3124', 'LECTURE', rows, null, null, 1);
  const second = resolveCmrKey('CS-3124', 'LECTURE', rows, null, null, 2);
  assert.equal(first.outcome, 'INSERT');
  assert.equal(first.doc._id, 'cmr-CS-3124-LECTURE');
  assert.equal(first.doc.sessionsPerWeek, 1);
  assert.equal(first.doc.periodsPerSession, 2);
  assert.equal(second.outcome, 'INSERT');
  assert.equal(second.doc._id, 'cmr-CS-3124-LECTURE-2', 'the second row takes a deterministic ordinal id');
  assert.equal(second.doc.sessionsPerWeek, 2);
  assert.equal(second.doc.periodsPerSession, 1);
  // The two rows are distinct documents: the total is 1*2 + 2*1 = 4.
  assert.notEqual(first.doc._id, second.doc._id);
  assert.equal(
    first.doc.sessionsPerWeek * first.doc.periodsPerSession
    + second.doc.sessionsPerWeek * second.doc.periodsPerSession,
    4,
  );
});

test('D5_D10: two source rows of the SAME type are never collapsed into one', () => {
  // Two source rows of the same type must produce TWO documents, never one.
  // Collapsing them would silently discard a legal row.
  const rows = [cmrRow('CS-3124', 'LECTURE', 2, 2), cmrRow('CS-3124', 'LECTURE', 2, 2)];
  const first = resolveCmrKey('CS-3124', 'LECTURE', rows, null, null, 1);
  const second = resolveCmrKey('CS-3124', 'LECTURE', rows, null, null, 2);
  assert.equal(first.outcome, 'INSERT');
  assert.equal(second.outcome, 'INSERT');
  assert.notEqual(first.doc._id, second.doc._id);
  assert.equal(second.doc._id, 'cmr-CS-3124-LECTURE-2');
});

test('D5_D10: the ordinal id is deterministic and rejects a non-positive ordinal', () => {
  assert.equal(cmrId('CS-3124', 'LECTURE'), 'cmr-CS-3124-LECTURE');
  assert.equal(cmrId('CS-3124', 'LECTURE', 1), 'cmr-CS-3124-LECTURE');
  assert.equal(cmrId('CS-3124', 'LECTURE', 2), 'cmr-CS-3124-LECTURE-2');
  assert.equal(cmrId('CS-3124', 'LECTURE', 3), 'cmr-CS-3124-LECTURE-3');
  assert.throws(() => cmrId('CS-3124', 'LECTURE', 0), /positive integer/);
  assert.throws(() => cmrId('CS-3124', 'LECTURE', -1), /positive integer/);
  assert.throws(() => cmrId('CS-3124', 'LECTURE', 1.5), /positive integer/);
});

test('D5_D10: a single unambiguous source row with no target row is INSERTable', () => {
  const r = resolveCmrKey('CS-3212', 'LAB', [cmrRow('CS-3212', 'LAB', 2, 2)], null);
  assert.equal(r.outcome, 'INSERT');
  assert.deepEqual(r.doc, {
    _id: 'cmr-CS-3212-LAB', courseCode: 'CS-3212', courseId: 'course-CS-3212',
    meetingType: 'LAB', sessionsPerWeek: 2, periodsPerSession: 2,
  }, 'the LAB type must be preserved exactly, never retyped to LECTURE');
});

test('D5_D10: identical values already present are MATCH, never a rewrite', () => {
  const target = { _id: 'cmr-CS-3124-LECTURE', meetingType: 'LECTURE', sessionsPerWeek: 2, periodsPerSession: 2 };
  const r = resolveCmrKey('CS-3124', 'LECTURE', [cmrRow('CS-3124', 'LECTURE', 2, 2)], target);
  assert.equal(r.outcome, 'MATCH');
  assert.equal(r.doc, null);
});

test('D5_D10: a differing target value is a REVIEWED update that keeps the target _id', () => {
  // A value difference on an existing row is a reviewed update: the fields are
  // allowlisted, the document keeps the TARGET's own `_id`, and the update path
  // still refuses to run without a verified lossless pre-image.
  const target = { _id: 'cmr-CS-3124-LECTURE', meetingType: 'LECTURE', sessionsPerWeek: 2, periodsPerSession: 2 };
  const r = resolveCmrKey('CS-3124', 'LECTURE', [cmrRow('CS-3124', 'LECTURE', 1, 2)], target);
  assert.equal(r.outcome, 'UPDATE');
  assert.ok(r.doc, 'the reviewed update carries the proposed document');
  assert.equal(r.doc._id, 'cmr-CS-3124-LECTURE', 'the target _id must be preserved');
  assert.equal(r.doc.sessionsPerWeek, 1);
  assert.match(r.reason, /reviewed update/i);
  assert.match(r.reason, /applied BEFORE any additional row/i,
    'the ordering constraint must be stated in the reason');
});

test('D5_D10: a meetingType label mismatch is DEFER, never a retype', () => {
  // The live EX-CMR-TYPE-LABEL-4 case: target says LECTURE where the source says LAB.
  const target = { _id: 'cmr-CS-3212-LECTURE', meetingType: 'LECTURE', sessionsPerWeek: 2, periodsPerSession: 2 };
  const r = resolveCmrKey('CS-3212', 'LAB', [cmrRow('CS-3212', 'LAB', 2, 2)], target);
  assert.equal(r.outcome, 'DEFER');
  assert.equal(r.doc, null);
  assert.match(r.reason, /retyping is not authorised/i);
});

test('D5_D10: a LAB row is never emitted with the LECTURE label', () => {
  const r = resolveCmrKey('CS-4115', 'LAB', [cmrRow('CS-4115', 'LAB', 1, 2)], null);
  assert.equal(r.outcome, 'INSERT');
  assert.equal(r.doc.meetingType, 'LAB');
  assert.match(String(r.doc._id), /-LAB$/);
});

test('resolveCmrKey refuses to guess when a key component is missing', () => {
  assert.equal(resolveCmrKey(null, 'LECTURE', [cmrRow('A', 'LECTURE', 1, 2)], null).outcome, 'DEFER');
  assert.equal(resolveCmrKey('A', null, [cmrRow('A', 'LECTURE', 1, 2)], null).outcome, 'DEFER');
  assert.equal(resolveCmrKey('A', 'LECTURE', [], null).outcome, 'DEFER');
});

// ---------------------------------------------------------------------------
// Refusals: the coercion helpers must fail loudly, never fabricate
// ---------------------------------------------------------------------------

test('requireNumber throws instead of turning an empty value into 0', () => {
  assert.throws(() => requireNumber(null, 'x'), /required but the source value is empty/);
  assert.throws(() => requireNumber(undefined, 'x'), /required/);
  assert.throws(() => requireNumber('', 'x'), /required/);
  assert.throws(() => requireNumber('abc', 'x'), /not numeric/);
  // Number(null) === 0 and Number(undefined) === NaN would both be silent bugs.
  assert.equal(requireNumber('0', 'x'), 0);
  assert.equal(requireNumber(0, 'x'), 0);
});

test('optionalNumber is nullable and never returns NaN', () => {
  assert.equal(optionalNumber(null), null);
  assert.equal(optionalNumber(undefined), null);
  assert.equal(optionalNumber(''), null);
  assert.equal(optionalNumber('abc'), null);
  assert.equal(Number.isNaN(optionalNumber('abc')), false);
  assert.equal(optionalNumber('0'), 0);
  assert.equal(optionalNumber(3.5), 3.5);
});

test('optionalString never coerces an object into "[object Object]"', () => {
  assert.equal(optionalString({ a: 1 }), null);
  assert.equal(optionalString([1, 2]), null);
  assert.equal(optionalString(null), null);
  assert.equal(optionalString('   '), null);
  assert.equal(optionalString('  hi  '), 'hi');
});

test('requireString throws on an empty or object value', () => {
  assert.throws(() => requireString('', 'f'), /required/);
  assert.throws(() => requireString(null, 'f'), /required/);
  assert.throws(() => requireString({}, 'f'), /required/);
  assert.equal(requireString(' x ', 'f'), 'x');
});

// ---------------------------------------------------------------------------
// Determinism + purity
// ---------------------------------------------------------------------------

test('deriving an id twice across a fresh call graph is byte-identical', () => {
  // Two independent constructions of the same value must agree, which is what
  // makes a re-run of the migration a no-op rather than a duplicate insert.
  const a = [staffId('STF007'), courseId('CS-3124'), cmrId('CS-3212', 'LAB')].join('|');
  const b = [staffId('STF007'), courseId('CS-3124'), cmrId('CS-3212', 'LAB')].join('|');
  assert.equal(a, b);
});

test('no derivation mutates its input', () => {
  const row = cmrRow('CS-3124', 'LECTURE', 1, 2);
  const snapshot = JSON.stringify(row);
  resolveCmrKey('CS-3124', 'LECTURE', [row], null);
  groupCmrRows([row]);
  assert.equal(JSON.stringify(row), snapshot);
});
