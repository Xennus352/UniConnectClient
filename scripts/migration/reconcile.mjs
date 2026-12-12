// ============================================================================
// SOURCE -> TARGET RECONCILIATION ENGINE.
//
// PURE. Takes already-read source rows and already-read target documents and
// returns a complete plan. It performs NO I/O, so it can be exhaustively tested
// offline and can never write on its own.
//
// EVERY RECORD LANDS IN EXACTLY ONE CLASS:
//
//   INSERT   - the source owns a record the target does not have; we would add it
//   MATCH    - identity AND all source-owned fields already agree; nothing to do
//   UPDATE   - identity agrees but a source-owned field differs
//   CONFLICT - identity agrees (or is contested) and no approved rule resolves it
//   DEFER    - identity or treatment is unresolved by policy; the record is held
//
// TWO HARD RULES, both derived from operator policy:
//
//   1. IDENTITY IS NEVER INFERRED FROM A NAME. Every join below uses a key that
//      the live schema actually guarantees to be unique (see `IDENTITY`). Where
//      no such key exists, the records are DEFERRED, not matched by resemblance.
//
//   2. TARGET-ONLY DOCUMENTS ARE NEVER TOUCHED. The planner only ever proposes
//      an INSERT for an `_id` it has proven absent, or an UPDATE bounded by an
//      explicit per-collection field allowlist. There is no delete path and no
//      whole-document replace.
// ============================================================================

import { docHash } from './canonical.mjs';
import { DECISIONS } from './decisions.mjs';
import {
  academicYear,
  bsonDateOrNull,
  cmrCourseRepresentability,
  cmrId,
  courseId,
  dateOnly,
  instantOrNull,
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
  majorId,
  teachingAssignmentGroupId,
  teachingAssignmentId,
  timeSlotId,
  userId,
  userSlugForStaff,
  userSlugForStudent,
} from './derive.mjs';
import { COLLECTION_POLICY } from './bridges.mjs';
import { DEFERRED_SOURCE_READS, EXCLUDED_SOURCE_TABLES } from './read-model.mjs';

// ---------------------------------------------------------------------------
// Classification vocabulary
// ---------------------------------------------------------------------------

export const OUTCOME = Object.freeze({
  INSERT: 'INSERT',
  MATCH: 'MATCH',
  UPDATE: 'UPDATE',
  CONFLICT: 'CONFLICT',
  DEFER: 'DEFER',
});

export const CLASSES = Object.freeze(['INSERT', 'MATCH', 'UPDATE', 'CONFLICT', 'DEFER']);

/**
 * Identity keys, taken from the LIVE schema and the ORIGINAL Spring Boot model
 * rather than from the repo DDL.
 *
 * The three flags distinguish DIFFERENT kinds of uniqueness, which the previous
 * version conflated:
 *
 *   `unique`               a database constraint PROVES one-to-one. Matching on
 *                          this key is provable.
 *   `appAssumed`           the APPLICATION treats the key as unique -- its
 *                          repository method returns `Optional`/a boolean, and the
 *                          data confirms it -- but NO database constraint backs
 *                          it. The key is usable for identity, and the reason
 *                          says so honestly.
 *   `dataVerifiedUnique`   the live data was checked and carries no duplicates.
 *
 * `unique: true` with no backing constraint is a claim the database does not
 * support, and it was wrong for three collections.
 */
export const IDENTITY = Object.freeze({
  roles: { source: 'role_name', target: '_id', unique: true, note: 'source uq_roles_role_name' },
  positions: { source: 'position_name', target: '_id', unique: true, note: 'source uq_positions_position_name' },
  majors: {
    source: 'major_code', target: '_id', unique: false, appAssumed: true, dataVerifiedUnique: true,
    note: 'NO database constraint on major_code; MajorRepository.findByMajorCode returns Optional, and the live '
      + 'data has 3 rows with 3 distinct codes',
  },
  semesters: {
    source: 'semester_no', target: '_id', unique: false, appAssumed: true, dataVerifiedUnique: true,
    note: 'NO database constraint on semester_no; chk_semesters_semester_no only asserts semester_no > 0. '
      + 'SemesterRepository.findBySemesterNo returns Optional, and the live data has 8 rows with 8 distinct values',
  },
  sections: {
    source: 'section_name', target: '_id', unique: false, appAssumed: true, dataVerifiedUnique: true,
    note: 'NO database constraint on section_name; SectionRepository.findBySectionName returns Optional, and the '
      + 'live data has 4 rows (A, B, C, CT) with 4 distinct names',
  },
  examTypes: { source: 'exam_type_name', target: '_id', unique: true, note: 'source uq_exam_types_exam_type_name' },
  organizationalUnits: { source: 'unit_code', target: '_id', unique: true, note: 'source uq_organizational_units_unit_code' },
  users: { source: 'email', target: '_id', unique: true, note: 'target UNIQUE index users.email' },
  staff: { source: 'staff_no', target: '_id', unique: true, note: 'source uq_staff_staff_no' },
  students: { source: 'roll_no', target: '_id', unique: true, note: 'target UNIQUE index students.rollNo' },
  courses: { source: 'course_code', target: '_id', unique: true, note: 'source uq_courses_course_code' },
  staffPositionAssignments: {
    source: '(staff_id, position_id, start_date)', target: '_id', unique: true,
    note: 'source uq_staff_position_assignments',
  },
  courseMeetingRequirements: {
    source: '(course_id, meeting_type)', target: '_id', unique: false,
    note: 'migration 001 declared UNIQUE (course_id, meeting_type) but the LIVE database has DROPPED it and '
      + 'replaced it with the constraint trigger enforce_cmr_total_4 (per-course weekly-period total must be 4); '
      + '14 keys carry 2 rows',
  },
  teachingAssignments: {
    source: '(term_id, course_id, section_id)', target: '_id', unique: false, appAssumed: true, dataVerifiedUnique: true,
    note: 'no database constraint, but TeachingAssignmentRepository treats the triple as unique '
      + '(existsByTerm_TermIdAndCourse_CourseIdAndSection_SectionId) and the live data has 0 duplicate triples in 212 rows',
  },
  teachingAssignmentGroups: {
    source: '(term_id, course_id)', target: '_id', unique: false, appAssumed: true, dataVerifiedUnique: true,
    note: 'the key is (term, course), NOT group_name: TeachingAssignmentGroupRepository.existsByTerm_TermIdAndCourse_CourseId '
      + 'and migration 019b:84-86 both key on it, and group_name is an EDITABLE label (019b:125-127 renames a group). '
      + 'The live data has 0 (term, course) pairs with more than one group',
  },
  academicTerms: { source: 'academic_year', target: '_id', unique: true, note: 'single row' },
  timeSlots: {
    source: 'period_no', target: '_id', unique: false, appAssumed: true, dataVerifiedUnique: true,
    note: 'NO database constraint on period_no; the target ids are slot-<periodNo> and the application orders by '
      + 'display_order, period_no (TimeSlotRepository.findAllByOrderByDisplayOrderAscPeriodNoAsc)',
  },
});

// ---------------------------------------------------------------------------
// Update allowlists -- which source-owned fields an UPDATE may touch.
//
// A field is listed ONLY if the source is unambiguously its owner AND the target
// stores it under a known name. Anything absent is never updated. This is the
// boundary that stops the plan from becoming a whole-document replace.
// ---------------------------------------------------------------------------

export const UPDATE_ALLOWLIST = Object.freeze({
  users: ['isActive', 'registrationStatus', 'failedLoginAttempts', 'accountLockedUntil', 'lastLogin'],
  students: ['studentName', 'phoneNo', 'address', 'batchYear', 'majorCode', 'majorId', 'semesterId',
    'semesterNo', 'sectionId', 'sectionName', 'termId'],
  staff: ['staffName', 'phoneNo', 'address', 'batchYear', 'joinedAt', 'leftDate', 'unitId', 'unitName'],
  courses: ['courseName', 'creditUnit', 'isRequired', 'displayOrder', 'majorCode', 'majorId',
    'semesterId', 'semesterNo', 'unitCode', 'unitId'],
  courseMeetingRequirements: ['sessionsPerWeek', 'periodsPerSession'],
  teachingAssignments: ['assignmentStatus'],
  organizationalUnits: ['unitName', 'unitType', 'description'],
  examTypes: ['examTypeName'],
  academicTerms: ['academicYear', 'startDate', 'endDate', 'status'],
  sections: ['sectionName'],
  semesters: ['semesterNo'],
  majors: ['majorName'],
  positions: ['positionName', 'description'],
  roles: ['roleName', 'description'],
  staffPositionAssignments: ['endDate', 'positionName', 'staffNo'],
  teachingAssignmentGroups: ['groupName'],
  timeSlots: ['startTime', 'endTime', 'displayOrder'],
});

/**
 * Fields that are DERIVED COPIES of a relationship the target also stores
 * elsewhere, and which therefore must not be updated on their own.
 *
 * WHY. The target stores each staff member's positions TWICE: inline in
 * `staff.positions[]` AND as `staffPositionAssignments` documents. The live
 * data is consistent -- 30 of 30 staff agree, 0 disagree, 0 neither. An update
 * that touched only `staff.positions[]` would break that consistency, and the
 * reconciliation's referential check would NOT notice, because a denormalised
 * copy is not a foreign key.
 *
 * The safe behaviour is to treat the inline copy as derived: the ONLY writer of
 * position data is the `staffPositionAssignments` collection, whose id already
 * encodes staff, position and start date. That NARROWS the update allowlist;
 * it never widens it.
 */
export const DERIVED_DUPLICATE_FIELDS = Object.freeze({
  staff: {
    fields: ['positions'],
    pairedCollection: 'staffPositionAssignments',
    note: 'staff.positions[] duplicates staffPositionAssignments; verified consistent on 30/30 live staff',
  },
});

/** Every field that an UPDATE proposes must be inside this list. */
export function isUpdatable(collection, field) {
  const derived = DERIVED_DUPLICATE_FIELDS[collection];
  if (derived && derived.fields.includes(field)) return false;
  const allow = UPDATE_ALLOWLIST[collection] || [];
  return allow.includes(field);
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Compare two values for "the target already holds what the source owns". */
function valuesAgree(a, b) {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  if (a instanceof Date || b instanceof Date) {
    const ta = a instanceof Date ? a.getTime() : Date.parse(String(a));
    const tb = b instanceof Date ? b.getTime() : Date.parse(String(b));
    return Number.isFinite(ta) && Number.isFinite(tb) && ta === tb;
  }
  if (typeof a === 'number' || typeof b === 'number') {
    const na = Number(a); const nb = Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na === nb;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    const aa = Array.isArray(a) ? a : [a];
    const bb = Array.isArray(b) ? b : [b];
    return aa.length === bb.length && aa.every((x, i) => String(x) === String(bb[i]));
  }
  return String(a) === String(b);
}

/**
 * Build a record result. `doc` is the document that WOULD be written; it is
 * kept even for MATCH so a dry-run diff can show the full intended shape.
 */
function result(collection, key, outcome, { doc = null, existing = null, changed = [], reason = '' } = {}) {
  return {
    collection,
    key,
    outcome,
    doc,
    existingId: existing ? String(existing._id) : null,
    changedFields: changed,
    reason,
    // A fingerprint of the intended document, stable across key order.
    docHash: doc ? docHash(doc) : null,
    // A fingerprint of what is already there, so a diff is provable later.
    existingHash: existing ? docHash(existing) : null,
  };
}

/**
 * Compare a proposed document against an existing one, restricted to the
 * collection's update allowlist. Returns the differing field names.
 */
function diffFields(collection, proposed, existing) {
  const changed = [];
  for (const field of UPDATE_ALLOWLIST[collection] || []) {
    if (!(field in proposed)) continue;
    if (!valuesAgree(proposed[field], existing[field])) changed.push(field);
  }
  return changed;
}

/**
 * Every field that differs, regardless of the update allowlist.
 *
 * Used ONLY to decide whether a document that ALREADY EXISTS agrees with the
 * source. A difference is then HELD (a CONFLICT), never turned into an
 * executable update -- so this never widens the update allowlist, it only
 * prevents a difference from being reported as agreement.
 */
function diffAllFields(proposed, existing) {
  const changed = [];
  for (const field of Object.keys(proposed)) {
    if (field === 'neonId') continue;
    if (!valuesAgree(proposed[field], existing[field])) changed.push(field);
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Reference lookups (built from target documents already read)
// ---------------------------------------------------------------------------

/**
 * An index of the target, keyed by whatever identity the planner needs.
 * Built once and passed around, so the planner stays pure and re-usable.
 */
export function buildTargetIndex(target) {
  const byId = (name) => new Map((target[name] || []).map((d) => [String(d._id), d]));
  const unitsById = byId('organizationalUnits');
  const sections = new Map((target.sections || []).map((d) => [String(d.sectionName), d]));
  const semesters = new Map((target.semesters || []).map((d) => [Number(d.semesterNo), d]));
  const majors = new Map((target.majors || []).map((d) => [String(d.majorCode), d]));
  const positions = new Map((target.positions || []).map((d) => [String(d.positionName), d]));

  return {
    raw: target,
    unitsById,
    unitsByCode: new Map([...unitsById.values()].map((d) => [String(d.unitCode), d])),
    sections,
    semesters,
    majors,
    positions,
    roles: new Map((target.roles || []).map((d) => [String(d.roleName), d])),
    examTypes: new Map((target.examTypes || []).map((d) => [String(d.examTypeName), d])),
    examTypesById: byId('examTypes'),
    usersById: byId('users'),
    usersByEmail: new Map((target.users || []).map((d) => [String(d.email).toLowerCase(), d])),
    staffById: byId('staff'),
    staffByNo: new Map((target.staff || []).map((d) => [String(d.staffNo), d])),
    studentsById: byId('students'),
    studentsByRoll: new Map((target.students || []).map((d) => [String(d.rollNo), d])),
    coursesById: byId('courses'),
    coursesByCode: new Map((target.courses || []).map((d) => [String(d.courseCode), d])),
    cmrById: byId('courseMeetingRequirements'),
    cmrByKey: new Map((target.courseMeetingRequirements || []).map((d) => [`${d.courseCode}|${d.meetingType}`, d])),
    taById: byId('teachingAssignments'),
    taByTriple: new Map((target.teachingAssignments || []).map((d) => [`${d.termId}|${d.courseCode}|${d.sectionId}`, d])),
    spaById: byId('staffPositionAssignments'),
    tagsById: byId('teachingAssignmentGroups'),
    termsById: byId('academicTerms'),
  };
}

/**
 * The UUID the target uses for a unit, when it can be resolved.
 *
 * CRITICAL: the target's `organizationalUnits._id` values do NOT match the live
 * source `organizational_units.unit_id` values (FCS is `b2ea0285...` in source
 * and `323fcc0e...` in target). The join is `unitCode`. `unitId` is therefore
 * looked up from the TARGET, never copied from the source.
 */
function targetUnit(unitCode, index) {
  const resolved = resolveUnit(unitCode);
  if (!resolved.target) return { unit: null, resolution: resolved };
  const unit = index.unitsByCode.get(resolved.target) || null;
  return { unit, resolution: resolved };
}

// ---------------------------------------------------------------------------
// Lookup collections
// ---------------------------------------------------------------------------

/** roles: identity is the role NAME, which is also the target `_id`. */
export function planRoles(source, index) {
  const out = [];
  for (const r of source.roles || []) {
    const roleName = requireString(r.role_name, 'roles.role_name');
    const existing = index.roles.get(roleName) || null;
    const doc = { _id: roleName, roleName, description: optionalString(r.description) };
    if (existing) {
      const changed = diffFields('roles', doc, existing);
      out.push(changed.length
        ? result('roles', roleName, OUTCOME.CONFLICT, { doc, existing, changed, reason: `target role differs on: ${changed.join(', ')}; identities are the app's authorisation codes and are not silently rewritten` })
        : result('roles', roleName, OUTCOME.MATCH, { doc, existing, reason: 'role already present and identical' }));
    } else {
      out.push(result('roles', roleName, OUTCOME.INSERT, { doc, reason: 'role absent from target' }));
    }
  }
  return out;
}

/** positions: identity is `position_name`, which is also the target `_id`. */
export function planPositions(source, index) {
  const out = [];
  for (const p of source.positions || []) {
    const positionName = requireString(p.position_name, 'positions.position_name');
    const existing = index.positions.get(positionName) || null;
    const doc = { _id: positionId(positionName), positionName, description: optionalString(p.description) };
    if (existing) {
      const changed = diffFields('positions', doc, existing);
      out.push(changed.length
        ? result('positions', positionName, OUTCOME.CONFLICT, { doc, existing, changed, reason: `description differs: ${changed.join(', ')}` })
        : result('positions', positionName, OUTCOME.MATCH, { doc, existing, reason: 'position already present' }));
    } else {
      out.push(result('positions', positionName, OUTCOME.INSERT, { doc, reason: 'position absent from target' }));
    }
  }
  return out;
}

export function planSemesters(source, index) {
  const out = [];
  for (const s of source.semesters || []) {
    const semesterNo = requireNumber(s.semester_no, 'semesters.semester_no');
    const existing = index.semesters.get(semesterNo) || null;
    const doc = { _id: semesterId(semesterNo), semesterNo };
    out.push(existing
      ? result('semesters', String(semesterNo), OUTCOME.MATCH, { doc, existing, reason: 'semester already present' })
      : result('semesters', String(semesterNo), OUTCOME.INSERT, { doc, reason: 'semester absent from target' }));
  }
  return out;
}

/**
 * sections: identity is `section_name`.
 *
 * `CT` is a REAL source section (50 teaching assignments reference it) that the
 * target does not have. Creating it is decision D8, which is OPEN, so it is
 * staged as a DEFER with the dependency named -- never inserted silently.
 */
export function planSections(source, index) {
  const out = [];
  for (const s of source.sections || []) {
    const sectionName = requireString(s.section_name, 'sections.section_name');
    const existing = index.sections.get(sectionName) || null;
    const doc = { _id: sectionId(sectionName), sectionName };
    if (existing) {
      out.push(result('sections', sectionName, OUTCOME.MATCH, { doc, existing, reason: 'section already present' }));
    } else {
      const d8 = DECISIONS.D8;
      const d8Approved = d8 && d8.status === 'APPROVED';
      if (sectionName === 'CT' && d8Approved) {
        out.push(result('sections', sectionName, OUTCOME.INSERT, {
          doc,
          reason: 'section CT absent from target; D8 approved creation',
        }));
      } else {
        const decision = sectionName === 'CT' ? 'D8' : 'D8 (unregistered section)';
        out.push(result('sections', sectionName, OUTCOME.DEFER, {
          doc,
          reason: `section ${sectionName} is absent from the target; creating it is blocked by open decision ${decision}`,
        }));
      }
    }
  }
  return out;
}

/**
 * majors: identity is `major_code`.
 *
 * `majors.unit_id` is a SOURCE uuid with no target equivalent; the target stores
 * a `unitId` that refers to its own unit `_id`s. The referenced unit is resolved
 * through the crosswalk, and an unresolvable unit DEFERS the major rather than
 * writing a dangling or invented reference.
 */
export function planMajors(source, index) {
  const out = [];
  for (const m of source.majors || []) {
    const majorCode = requireString(m.major_code, 'majors.major_code');
    const unitCode = source.unitCodeByUnitId ? source.unitCodeByUnitId.get(String(m.unit_id)) : null;
    const { unit, resolution } = targetUnit(unitCode, index);
    const existing = index.majors.get(majorCode) || null;

    if (!unit) {
      out.push(result('majors', majorCode, OUTCOME.DEFER, {
        reason: `major ${majorCode} references unit ${unitCode ?? '(unknown)'}, which has no target unit `
          + `(${resolution.state}); a major must not point at a guessed or dangling unitId`,
      }));
      continue;
    }

    const doc = { _id: majorId(majorCode), majorCode, majorName: requireString(m.major_name, 'majors.major_name'), unitId: String(unit._id) };
    if (existing) {
      const changed = diffFields('majors', doc, existing);
      out.push(changed.length
        ? result('majors', majorCode, OUTCOME.CONFLICT, { doc, existing, changed, reason: `major differs on: ${changed.join(', ')}; the referenced unit is app data and is not rewritten` })
        : result('majors', majorCode, OUTCOME.MATCH, { doc, existing, reason: 'major already present' }));
    } else {
      out.push(result('majors', majorCode, OUTCOME.INSERT, { doc, reason: 'major absent from target' }));
    }
  }
  return out;
}

/**
 * examTypes: decision D4 (APPROVED).
 *
 * The approval maps the two source NAMES onto two EXISTING target ids. It
 * explicitly authorises no creation, so an unmapped name is staged, never
 * inserted. The target id is kept even though it differs from the source uuid --
 * ids are not interchangeable across systems.
 */
export function planExamTypes(source, index) {
  const out = [];
  const claimedTargetIds = new Set();
  for (const e of source.exam_types || []) {
    const name = requireString(e.exam_type_name, 'exam_types.exam_type_name');
    const mapping = resolveExamType(name);
    if (!mapping.mapped) {
      out.push(result('examTypes', name, OUTCOME.DEFER, {
        doc: { _id: null, examTypeName: name },
        reason: `source exam type "${name}" has no approved mapping; D4 authorises mapping onto existing ids only, never creation`,
      }));
      continue;
    }
    const existing = index.examTypesById.get(mapping.id) || null;
    if (!existing) {
      // The approval named this id, but it is not in the target. That is a
      // contradiction between the recorded approval and live reality: surface it.
      out.push(result('examTypes', name, OUTCOME.CONFLICT, {
        doc: { _id: mapping.id, examTypeName: name },
        reason: `D4 maps "${name}" to ${mapping.id}, but that id does not exist in the target; the approval authorises no creation`,
      }));
      continue;
    }
    claimedTargetIds.add(String(mapping.id));
    out.push(result('examTypes', name, OUTCOME.MATCH, {
      doc: { _id: mapping.id, examTypeName: existing.examTypeName },
      existing,
      reason: `mapped onto existing target id ${mapping.id}`,
    }));
  }

  // Target exam types with NO source counterpart. The target holds 4 and the
  // source 2 ("Mid Term", "Final Term"); the other two are MongoDB-only and
  // must be preserved. Reporting them keeps the "every target document is
  // accounted for" property true for this collection.
  for (const d of index.examTypesById.values()) {
    if (claimedTargetIds.has(String(d._id))) continue;
    out.push(result('examTypes', String(d._id), OUTCOME.MATCH, {
      doc: null, existing: d,
      reason: 'target-only exam type with no source counterpart; PRESERVED untouched',
    }));
  }
  return out;
}

/**
 * academicTerms: decision D1 (APPROVED, Option A).
 *
 * The source has one row, "2025-2026"; the target has one document already
 * holding the numeric end-year 2026. Option A therefore produces NO write. The
 * planner computes the year and compares, so "zero inserts" is PROVEN rather
 * than asserted.
 */
export function planAcademicTerms(source, index) {
  const out = [];
  for (const t of source.academic_terms || []) {
    const sourceLabel = requireString(t.academic_year, 'academic_terms.academic_year');
    const { year, rule } = academicYear(sourceLabel);
    const existing = index.termsById.get('term-active') || null;

    if (year === null) {
      out.push(result('academicTerms', sourceLabel, OUTCOME.DEFER, {
        reason: `academic_year "${sourceLabel}" contains no year under the D1 rule (${rule})`,
      }));
      continue;
    }

    const doc = {
      _id: 'term-active',
      academicYear: year,
      // `start_date`/`end_date` are true `date` columns, so `dateOnly` recovers
      // the original calendar day on any runner timezone (see derive.dateOnly).
      startDate: dateOnly(t.start_date),
      endDate: dateOnly(t.end_date),
      status: requireString(t.status, 'academic_terms.status'),
    };

    if (existing) {
      const changed = diffFields('academicTerms', doc, existing);
      out.push(changed.length
        ? result('academicTerms', sourceLabel, OUTCOME.UPDATE, {
          doc, existing, changed,
          reason: `source-owned term fields differ: ${changed.join(', ')} (D1 approved the end-year rule)`,
        })
        : result('academicTerms', sourceLabel, OUTCOME.MATCH, {
          doc, existing,
          reason: `target already holds academicYear ${year} under the D1 end-year rule; no write required`,
        }));
    } else {
      out.push(result('academicTerms', sourceLabel, OUTCOME.INSERT, { doc, reason: 'no active term document exists in the target' }));
    }
  }
  return out;
}

/**
 * organizationalUnits.
 *
 * Two target units have NO source counterpart (confirm by `_id`, never by name).
 * They are reported as TARGET_ONLY informational rows so the operator can see
 * them; they are not planned for any change.
 */
export function planOrganizationalUnits(source, index) {
  const out = [];
  const matchedTargetIds = new Set();

  for (const u of source.organizational_units || []) {
    const unitCode = requireString(u.unit_code, 'organizational_units.unit_code');
    const unitName = requireString(u.unit_name, 'organizational_units.unit_name');
    const { target: targetCode, state, reason: why } = resolveUnit(unitCode);

    if (!targetCode) {
      out.push(result('organizationalUnits', unitCode, OUTCOME.DEFER, {
        doc: { unitCode, unitName, unitType: optionalString(u.unit_type) },
        reason: `source unit ${unitCode} ("${unitName}") is ${state}: ${why}`,
      }));
      continue;
    }

    const existing = index.unitsByCode.get(targetCode) || null;
    if (!existing) {
      out.push(result('organizationalUnits', unitCode, OUTCOME.CONFLICT, {
        doc: { unitCode: targetCode, unitName, unitType: optionalString(u.unit_type) },
        reason: `crosswalk maps ${unitCode} -> ${targetCode}, but no target unit has that code; the operator retained all ${index.unitsByCode.size} existing units`,
      }));
      continue;
    }
    matchedTargetIds.add(String(existing._id));

    const doc = {
      _id: String(existing._id),
      unitCode: targetCode,
      unitName,
      unitType: optionalString(u.unit_type),
      description: optionalString(u.description),
    };
    const changed = diffFields('organizationalUnits', doc, existing);
    // `unitName` differing is expected for NL -> DNL only if the names differ;
    // they do not, so any difference is a genuine divergence.
    out.push(changed.length
      ? result('organizationalUnits', unitCode, OUTCOME.CONFLICT, {
        doc, existing, changed,
        reason: `target unit ${targetCode} differs on: ${changed.join(', ')}; renaming or retyping an existing unit is not authorised`,
      })
      : result('organizationalUnits', unitCode, OUTCOME.MATCH, { doc, existing, reason: `maps to existing target unit ${targetCode}` }));
  }

  // Target-only units, reported explicitly rather than left implicit.
  for (const unit of index.unitsById.values()) {
    if (!matchedTargetIds.has(String(unit._id))) {
      out.push(result('organizationalUnits', String(unit.unitCode), OUTCOME.MATCH, {
        doc: null, existing: unit,
        reason: 'target-only unit with no source counterpart; PRESERVED untouched (never deleted to reconcile a count)',
      }));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Core entity collections
// ---------------------------------------------------------------------------

/** users: identity is the email (the target's only uniqueness guarantee here). */
export function planUsers(source, index) {
  const out = [];
  const roleNameById = new Map((source.roles || []).map((r) => [String(r.role_id), String(r.role_name)]));
  const seenEmails = new Set();

  // The target's own user `_id` convention is "the natural key with a `user-`
  // prefix", VERIFIED against all 271 live target documents: `user-STF000` for a
  // staff member and `user-UCSTGO-1001` for a student. ZERO of them use an
  // email slug. So the derivable id comes from the linked staff_no / roll_no.
  const staffNoByUserId = new Map((source.staff || []).map((s) => [String(s.user_id), String(s.staff_no)]));
  const rollNoByUserId = new Map((source.students || []).map((s) => [String(s.user_id), String(s.roll_no)]));

  for (const u of source.users || []) {
    const email = requireString(u.email, 'users.email').toLowerCase();
    if (seenEmails.has(email)) {
      out.push(result('users', email, OUTCOME.CONFLICT, {
        reason: 'two source users share this email; the target has a UNIQUE index on email so only one can exist',
      }));
      continue;
    }
    seenEmails.add(email);

    const roleName = roleNameById.get(String(u.role_id));
    if (!roleName) {
      out.push(result('users', email, OUTCOME.DEFER, { reason: `role_id ${u.role_id} does not resolve to a source role` }));
      continue;
    }

    const existing = index.usersByEmail.get(email) || null;

    // A user is a CREDENTIAL-BEARING record. The source is authoritative for
    // everything except the password hash, which is only ever written on INSERT
    // and is never rehashed or rewritten on an existing account.
    const doc = {
      _id: existing ? String(existing._id) : null,
      email,
      roleName,
      isActive: u.is_active === true,
      failedLoginAttempts: optionalNumber(u.failed_login_attempts) ?? 0,
      accountLockedUntil: bsonDateOrNull(u.account_locked_until),
      registrationStatus: requireString(u.registration_status, 'users.registration_status'),
      lastLogin: bsonDateOrNull(u.last_login),
      neonId: String(u.user_id),
    };

    if (!existing) {
      // A source-only account. Creating it still needs an approved D7.x account
      // policy -- but the REASON differs, and the difference matters:
      //
      //  * the account HAS a natural key in the source (a staff_no or a roll_no),
      //    so the target's own id convention yields a DETERMINISTIC id. Only
      //    the policy is missing.
      //  * the account has NO natural key, so ANY id would be invented. That id
      //    is never minted: the proposed document carries no `_id` at all.
      const staffNo = staffNoByUserId.get(String(u.user_id));
      const rollNo = rollNoByUserId.get(String(u.user_id));
      const derivable = staffNo
        ? { kind: 'staff', naturalKey: staffNo, keyName: 'staff_no', id: userId(userSlugForStaff(staffNo)) }
        : rollNo
          ? { kind: 'student', naturalKey: rollNo, keyName: 'roll_no', id: userId(userSlugForStudent(rollNo)) }
          : null;

      if (derivable) {
        out.push(result('users', email, OUTCOME.DEFER, {
          doc: { ...doc, _id: derivable.id, passwordHash: '(present in source, not read)' },
          reason: `source-only ${derivable.kind} account: its target _id is DETERMINISTICALLY derivable as `
            + `${derivable.id} from the ${derivable.keyName} ${derivable.naturalKey} (the target id convention); `
            + 'creating the account still requires an approved D7.x account policy',
        }));
      } else {
        out.push(result('users', email, OUTCOME.DEFER, {
          doc: { ...doc, passwordHash: '(present in source, not read)' },
          reason: 'source-only account with NO natural key: it is neither a staff member nor a student, so no '
            + 'staff_no or roll_no exists to derive the target _id from, and the target id convention '
            + '("user-" + the natural key) admits no other source. An id would have to be invented, so none is '
            + 'proposed; an explicit D7.x account-creation policy is required.',
        }));
      }
      continue;
    }

    const changed = diffFields('users', doc, existing);
    out.push(changed.length
      ? result('users', email, OUTCOME.UPDATE, {
        doc, existing, changed,
        reason: `source-owned account fields differ: ${changed.join(', ')}; the password hash is NEVER part of this set`,
      })
      : result('users', email, OUTCOME.MATCH, { doc, existing, reason: 'account already agrees with the source' }));
  }

  // Target-only users, reported explicitly. KEY-based: a source user that DEFERS
  // (e.g. the D7.x source-only accounts) is absent from the target, so it cannot
  // claim anything; a source user that is matched claims its target by email.
  const claimedEmails = new Set((source.users || []).map((u) => String(u.email).toLowerCase()));
  for (const u of index.usersById.values()) {
    if (!claimedEmails.has(String(u.email).toLowerCase())) {
      out.push(result('users', String(u.email), OUTCOME.MATCH, {
        doc: null, existing: u,
        reason: 'target-only account with no source counterpart; PRESERVED untouched (D7.5)',
      }));
    }
  }
  return out;
}

/** staff: identity is `staff_no` (source uq_staff_staff_no). */
export function planStaff(source, index) {
  const out = [];
  const unitCodeById = new Map((source.organizational_units || []).map((u) => [String(u.unit_id), String(u.unit_code)]));
  const emailByUserId = new Map((source.users || []).map((u) => [String(u.user_id), String(u.email).toLowerCase()]));
  const positionsByStaff = new Map();
  for (const a of source.staff_position_assignments || []) {
    const sid = String(a.staff_id);
    if (!positionsByStaff.has(sid)) positionsByStaff.set(sid, []);
    positionsByStaff.get(sid).push(a);
  }
  const positionNameById = new Map((source.positions || []).map((p) => [String(p.position_id), String(p.position_name)]));

  for (const s of source.staff || []) {
    const staffNo = requireString(s.staff_no, 'staff.staff_no');
    const email = emailByUserId.get(String(s.user_id)) || null;
    const user = email ? (index.usersByEmail.get(email) || null) : null;

    // The target counterpart is looked up FIRST, so that a source row which
    // DEFERS for an unrelated reason still shows WHICH target document it
    // corresponds to. Without it, a target document whose source row was held
    // (for example a staff member in a unit with no target equivalent) is
    // neither reported as target-only nor shown as held -- it simply vanishes
    // from the plan, and "every target document is accounted for" stops being
    // true.
    const existing = index.staffByNo.get(staffNo) || null;

    if (!user) {
      out.push(result('staff', staffNo, OUTCOME.DEFER, {
        existing,
        reason: email
          ? `staff ${staffNo} belongs to user ${email}, which is not present in the target`
          : `staff ${staffNo} has no resolvable source user`,
      }));
      continue;
    }

    // staff.unit_id is a SOURCE uuid; the target stores its OWN unit _id.
    const unitCode = unitCodeById.get(String(s.unit_id));
    const { unit, resolution } = targetUnit(unitCode, index);
    if (unitCode && !unit) {
      out.push(result('staff', staffNo, OUTCOME.DEFER, {
        existing,
        reason: `staff ${staffNo} belongs to unit ${unitCode}, which has no target unit (${resolution.state}); `
          + 'writing a guessed unitId would corrupt the foreign key',
      }));
      continue;
    }

    const assignments = (positionsByStaff.get(String(s.staff_id)) || [])
      .slice()
      .sort((a, b) => (dateOnly(a.start_date) || '').localeCompare(dateOnly(b.start_date) || ''));
    const positions = assignments.map((a) => positionNameById.get(String(a.position_id))).filter(Boolean);
    if (positions.length === 0) {
      out.push(result('staff', staffNo, OUTCOME.DEFER, {
        existing,
        reason: `staff ${staffNo} has no position assignment; target staff.positions must not be left empty or invented`,
      }));
      continue;
    }

    const doc = {
      _id: staffId(staffNo),
      staffNo,
      staffName: requireString(s.staff_name, 'staff.staff_name'),
      phoneNo: optionalString(s.phone_no),
      address: optionalString(s.address),
      batchYear: optionalNumber(s.batch_year),
      joinedAt: dateOnly(s.joined_at),
      leftDate: dateOnly(s.left_date),
      unitId: unit ? String(unit._id) : null,
      unitName: unit ? String(unit.unitName) : null,
      userId: String(user._id),
      positions,
      neonId: String(s.staff_id),
    };

    if (!existing) {
      out.push(result('staff', staffNo, OUTCOME.INSERT, { doc, reason: 'staff absent from target; its user is present' }));
      continue;
    }
    const changed = diffFields('staff', doc, existing);
    out.push(changed.length
      ? result('staff', staffNo, OUTCOME.UPDATE, { doc, existing, changed, reason: `source-owned staff fields differ: ${changed.join(', ')}` })
      : result('staff', staffNo, OUTCOME.MATCH, { doc, existing, reason: 'staff already agrees with the source' }));
  }

  const claimedStaffNos = new Set((source.staff || []).map((s) => String(s.staff_no)));
  for (const s of index.staffById.values()) {
    if (!claimedStaffNos.has(String(s.staffNo))) {
      out.push(result('staff', String(s.staffNo), OUTCOME.MATCH, {
        doc: null, existing: s, reason: 'target-only staff record; PRESERVED untouched',
      }));
    }
  }
  return out;
}

/** students: identity is `roll_no` (target UNIQUE index students.rollNo). */
export function planStudents(source, index, ctx = {}) {
  const out = [];
  const emailByUserId = new Map((source.users || []).map((u) => [String(u.user_id), String(u.email).toLowerCase()]));
  const majorCodeById = new Map((source.majors || []).map((m) => [String(m.major_id), String(m.major_code)]));
  const semesterNoById = new Map((source.semesters || []).map((s) => [String(s.semester_id), Number(s.semester_no)]));
  const sectionNameById = new Map((source.sections || []).map((s) => [String(s.section_id), String(s.section_name)]));
  const plannedSectionIds = ctx.plannedSectionIds || new Set();

  for (const st of source.students || []) {
    const rollNo = requireString(st.roll_no, 'students.roll_no');
    const email = emailByUserId.get(String(st.user_id)) || null;
    const user = email ? (index.usersByEmail.get(email) || null) : null;

    if (!user) {
      out.push(result('students', rollNo, OUTCOME.DEFER, {
        reason: email
          ? `student ${rollNo} belongs to user ${email}, which is not present in the target`
          : `student ${rollNo} has no resolvable source user`,
      }));
      continue;
    }

    const majorCode = majorCodeById.get(String(st.major_id)) || null;
    const major = majorCode ? (index.majors.get(majorCode) || null) : null;
    const semesterNo = semesterNoById.get(String(st.semester_id)) ?? null;
    const sectionName = sectionNameById.get(String(st.section_id)) ?? null;

    // A student's section may be CT, which does not exist in the target yet.
    let section = null;
    if (sectionName) {
      if (plannedSectionIds.has(sectionName)) {
        section = { _id: sectionId(sectionName), sectionName };
      } else {
        section = index.sections.get(sectionName) || null;
        if (!section) {
          out.push(result('students', rollNo, OUTCOME.DEFER, {
            reason: `student ${rollNo} is in section ${sectionName}, which the target does not have (open decision D8)`,
          }));
          continue;
        }
      }
    }

    if (!major) {
      out.push(result('students', rollNo, OUTCOME.DEFER, {
        reason: `student ${rollNo} references major ${majorCode ?? '(unknown)'}, which has no resolved target major`,
      }));
      continue;
    }

    const doc = {
      _id: studentId(rollNo),
      rollNo,
      studentName: requireString(st.student_name, 'students.student_name'),
      phoneNo: optionalString(st.phone_no),
      address: optionalString(st.address),
      batchYear: optionalNumber(st.batch_year),
      majorId: String(major._id),
      majorCode,
      semesterId: semesterNo === null ? null : semesterId(semesterNo),
      semesterNo,
      sectionId: section ? String(section._id) : null,
      sectionName: section ? String(section.sectionName) : null,
      termId: 'term-active',
      userId: String(user._id),
      neonId: String(st.student_id),
    };

    const existing = index.studentsByRoll.get(rollNo) || null;
    if (!existing) {
      out.push(result('students', rollNo, OUTCOME.INSERT, { doc, reason: 'student absent from target; its user is present' }));
      continue;
    }
    const changed = diffFields('students', doc, existing);
    out.push(changed.length
      ? result('students', rollNo, OUTCOME.UPDATE, { doc, existing, changed, reason: `source-owned student fields differ: ${changed.join(', ')}` })
      : result('students', rollNo, OUTCOME.MATCH, { doc, existing, reason: 'student already agrees with the source' }));
  }

  // Target-only detection is KEY-based, not `existingId`-based: a source row that
  // DEFERS for an unrelated reason (e.g. an unresolved major) still PROVES its
  // target counterpart exists, and must not be re-reported as target-only.
  const claimed = new Set((source.students || []).map((st) => String(st.roll_no)));
  for (const s of index.studentsById.values()) {
    if (!claimed.has(String(s.rollNo))) {
      out.push(result('students', String(s.rollNo), OUTCOME.MATCH, {
        doc: null, existing: s, reason: 'target-only student record; PRESERVED untouched',
      }));
    }
  }
  return out;
}

/** courses: identity is `course_code` (source uq_courses_course_code). */
export function planCourses(source, index) {
  const out = [];
  const unitCodeById = new Map((source.organizational_units || []).map((u) => [String(u.unit_id), String(u.unit_code)]));
  const majorCodeById = new Map((source.majors || []).map((m) => [String(m.major_id), String(m.major_code)]));
  const semesterNoById = new Map((source.semesters || []).map((s) => [String(s.semester_id), Number(s.semester_no)]));

  for (const c of source.courses || []) {
    const courseCode = requireString(c.course_code, 'courses.course_code');
    const unitCode = unitCodeById.get(String(c.unit_id)) || null;
    const { unit, resolution } = targetUnit(unitCode, index);
    const majorCode = majorCodeById.get(String(c.major_id)) || null;
    const major = majorCode ? (index.majors.get(majorCode) || null) : null;
    const semesterNo = semesterNoById.get(String(c.semester_id)) ?? null;

    const existing = index.coursesByCode.get(courseCode) || null;

    if (!unit) {
      out.push(result('courses', courseCode, OUTCOME.DEFER, {
        existing,
        reason: `course ${courseCode} belongs to unit ${unitCode ?? '(unknown)'}, which has no target unit `
          + `(${resolution.state}); inserting it would create a dangling unitId`,
      }));
      continue;
    }
    if (!major) {
      out.push(result('courses', courseCode, OUTCOME.DEFER, {
        existing,
        reason: `course ${courseCode} references major ${majorCode ?? '(unknown)'}, which has no resolved target major`,
      }));
      continue;
    }

    const doc = {
      _id: courseId(courseCode),
      courseCode,
      courseName: requireString(c.course_name, 'courses.course_name'),
      creditUnit: requireNumber(c.credit_unit, 'courses.credit_unit'),
      isRequired: c.is_required === true,
      displayOrder: optionalNumber(c.display_order) ?? 0,
      majorId: String(major._id),
      majorCode,
      semesterId: semesterNo === null ? null : semesterId(semesterNo),
      semesterNo,
      unitId: String(unit._id),
      unitCode: resolution.target,
      neonId: String(c.course_id),
    };

    if (!existing) {
      out.push(result('courses', courseCode, OUTCOME.INSERT, { doc, reason: 'course absent from target' }));
      continue;
    }
    const changed = diffFields('courses', doc, existing);
    out.push(changed.length
      ? result('courses', courseCode, OUTCOME.UPDATE, { doc, existing, changed, reason: `source-owned course fields differ: ${changed.join(', ')}` })
      : result('courses', courseCode, OUTCOME.MATCH, { doc, existing, reason: 'course already agrees with the source' }));
  }

  const claimedCodes = new Set((source.courses || []).map((c) => String(c.course_code)));
  for (const c of index.coursesById.values()) {
    if (!claimedCodes.has(String(c.courseCode))) {
      out.push(result('courses', String(c.courseCode), OUTCOME.MATCH, {
        doc: null, existing: c,
        reason: 'target-only course; PRESERVED untouched (never deleted to reconcile a count difference)',
      }));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Relationships
// ---------------------------------------------------------------------------

/**
 * timeSlots.
 *
 * The source has NO unique constraint on `period_no`; the application orders by
 * `display_order, period_no` (`TimeSlotRepository.findAllByOrderByDisplayOrderAscPeriodNoAsc`),
 * so the period number is the practical identity. The target's own convention
 * is `slot-<periodNo>` (verified against all 6 live target documents), and the
 * source ids are `md5('slot-<n>')::uuid` (migration `005`), which are not
 * portable across systems.
 *
 * The target's 6 slots and the source's 6 rows agree on period, times and
 * display order, so all six are MATCH. The target's own `_id` is preserved.
 */
export function planTimeSlots(source, index) {
  const out = [];
  const byPeriod = new Map();
  for (const t of index.raw?.timeSlots || []) {
    byPeriod.set(Number(t.periodNo), t);
  }

  for (const s of source.time_slots || []) {
    const periodNo = requireNumber(s.period_no, 'time_slots.period_no');
    const existing = byPeriod.get(Number(periodNo)) || null;
    const doc = {
      _id: existing ? String(existing._id) : timeSlotId(periodNo),
      periodNo: Number(periodNo),
      startTime: wallClock(s.start_time),
      endTime: wallClock(s.end_time),
      displayOrder: requireNumber(s.display_order, 'time_slots.display_order'),
    };

    if (existing) {
      const changed = diffFields('timeSlots', doc, existing);
      out.push(changed.length
        ? result('timeSlots', String(periodNo), OUTCOME.CONFLICT, {
          doc, existing, changed,
          reason: `time slot ${periodNo} differs on: ${changed.join(', ')}; changing an existing slot's schedule `
            + 'requires an approved source-owned-field policy',
        })
        : result('timeSlots', String(periodNo), OUTCOME.MATCH, {
          doc, existing, reason: 'time slot already present',
        }));
    } else {
      out.push(result('timeSlots', String(periodNo), OUTCOME.INSERT, {
        doc, reason: 'time slot absent from target',
      }));
    }
  }

  // Target slots with no source row at all.
  const sourcePeriods = new Set((source.time_slots || []).map((s) => Number(s.period_no)));
  for (const d of index.raw?.timeSlots || []) {
    if (!sourcePeriods.has(Number(d.periodNo))) {
      out.push(result('timeSlots', String(d._id), OUTCOME.MATCH, {
        doc: null, existing: d, reason: 'target-only time slot; PRESERVED untouched',
      }));
    }
  }
  return out;
}

/**
 * A wall-clock TIME WITHOUT TIME ZONE, as the target stores it.
 *
 * The source column is `time without time zone` (migration `001:274-275`). The
 * application deliberately does NOT force a Hibernate time zone, because
 * converting a wall-clock period through UTC shifted every LocalTime by the
 * JVM offset (`application.yml:50-56`). The value must therefore be carried
 * through unconverted, exactly as a `HH:MM:SS` string.
 */
function wallClock(value) {
  if (value == null) return null;
  if (typeof value === 'string') return value.slice(0, 8);
  if (value instanceof Date) {
    const h = String(value.getHours()).padStart(2, '0');
    const m = String(value.getMinutes()).padStart(2, '0');
    const s = String(value.getSeconds()).padStart(2, '0');
    return `${h}:${m}:${s}`;
  }
  return null;
}

/**
 * staffPositionAssignments.
 *
 * The source is UNIQUE on `(staff_id, position_id, start_date)`, so identity is
 * provable. This guard matters: source staff STF007 appears twice with the SAME
 * position and start date but a different `position_assignment_id`. That is a
 * duplicate business key, not two assignments, and the target cannot hold both.
 */
export function planStaffPositionAssignments(source, index) {
  const out = [];
  const staffNoById = new Map((source.staff || []).map((s) => [String(s.staff_id), String(s.staff_no)]));
  const positionNameById = new Map((source.positions || []).map((p) => [String(p.position_id), String(p.position_name)]));

  for (const a of source.staff_position_assignments || []) {
    const staffNo = staffNoById.get(String(a.staff_id));
    const positionName = positionNameById.get(String(a.position_id));
    const startDate = dateOnly(a.start_date);
    if (!staffNo || !positionName || !startDate) {
      out.push(result('staffPositionAssignments', String(a.position_assignment_id), OUTCOME.DEFER, {
        reason: 'assignment has an unresolvable staff, position or start date',
      }));
      continue;
    }

    const certId = staffPositionAssignmentId(staffNo, positionName, startDate);
    const existing = index.spaById.get(certId) || null;
    const doc = {
      _id: certId,
      staffId: staffId(staffNo),
      staffNo,
      positionId: positionId(positionName),
      positionName,
      startDate,
      endDate: dateOnly(a.end_date),
    };

    if (existing) {
      const changed = diffFields('staffPositionAssignments', doc, existing);
      out.push(changed.length
        ? result('staffPositionAssignments', certId, OUTCOME.UPDATE, { doc, existing, changed, reason: `assignment differs: ${changed.join(', ')}` })
        : result('staffPositionAssignments', certId, OUTCOME.MATCH, { doc, existing, reason: 'assignment already matches' }));
    } else {
      out.push(result('staffPositionAssignments', certId, OUTCOME.INSERT, { doc, reason: 'assignment absent from target' }));
    }
  }

  // Duplicate business keys in the SOURCE: distinct source pks, identical
  // (staff, position, start). The target's derived _id collapses them, so one
  // would overwrite the other -- report rather than silently drop one.
  const byCert = new Map();
  for (const r of out) {
    if (!byCert.has(r.key)) byCert.set(r.key, []);
    byCert.get(r.key).push(r);
  }
  const deduped = [];
  for (const [, group] of byCert) {
    if (group.length === 1) { deduped.push(group[0]); continue; }
    deduped.push(result('staffPositionAssignments', group[0].key, OUTCOME.CONFLICT, {
      doc: group[0].doc,
      reason: `source contains ${group.length} rows with the same (staff, position, start date); `
        + 'they share one derived _id and one would silently displace the other, so this assignment is held',
    }));
  }
  return deduped;
}

/**
 * courseMeetingRequirements -- decision D5_D10 (OPEN).
 *
 * THE PROBLEM THIS SOLVES. The target stores one document per
 * (course, meetingType): its `_id` is `cmr-<courseCode>-<meetingType>`. The
 * source has NO such constraint -- the live database DROPPED the
 * `UNIQUE (course_id, meeting_type)` that migration `001:291` declared, and
 * replaced it with a constraint trigger `enforce_cmr_total_4` that requires
 * every course's `SUM(sessions_per_week * periods_per_session)` to equal 4.
 *
 * So a naive per-key mapping is UNSAFE in two distinct ways:
 *
 *  1. The source carries 14 courses with TWO LECTURE rows each. One target id
 *     cannot hold both, and collapsing them silently discards a legal row.
 *  2. The source carries 10 courses with a LAB component. The target records
 *     those courses as a single `LECTURE 2x2` row. INSERTING the LAB row
 *     alongside it would give the target course 4 + 2 = 6 weekly periods,
 *     silently breaking the very invariant the source database enforces -- and
 *     the insert would look successful.
 *
 * Therefore the check is COURSE-CENTRIC: before any key is classified, the
 * whole row set of a course is tested against the whole row set the target
 * holds for it (`cmrCourseRepresentability`). A course whose row set cannot be
 * represented losslessly is HELD, with the exact row-level loss named.
 *
 * WHAT THIS DOES NOT DO. It never treats an equal per-course TOTAL as
 * equality of ROWS. `LECTURE 2x2` and `LECTURE 1x2` + `LECTURE 2x1` are
 * different data with different scheduling consequences, and the planner
 * compares rows, never totals.
 */
export function planCourseMeetingRequirements(source, index) {
  const out = [];
  const codeById = new Map((source.courses || []).map((c) => [String(c.course_id), String(c.course_code)]));

  const rows = [];
  for (const m of source.course_meeting_requirements || []) {
    const code = codeById.get(String(m.course_id));
    if (!code) {
      out.push(result('courseMeetingRequirements', String(m.requirement_id), OUTCOME.DEFER, {
        reason: 'CMR row references a course_id that does not resolve to a source course',
      }));
      continue;
    }
    rows.push({
      requirementId: String(m.requirement_id),
      courseCode: code,
      meetingType: requireString(m.meeting_type, 'course_meeting_requirements.meeting_type'),
      sessionsPerWeek: requireNumber(m.sessions_per_week, 'sessions_per_week'),
      periodsPerSession: requireNumber(m.periods_per_session, 'periods_per_session'),
    });
  }

  // The target's row set per course, and the source's row set per course.
  const targetRowsByCourse = new Map();
  for (const doc of index.cmrByKey.values()) {
    const code = String(doc.courseCode);
    if (!targetRowsByCourse.has(code)) targetRowsByCourse.set(code, []);
    targetRowsByCourse.get(code).push(doc);
  }
  const sourceRowsByCourse = new Map();
  for (const r of rows) {
    if (!sourceRowsByCourse.has(r.courseCode)) sourceRowsByCourse.set(r.courseCode, []);
    sourceRowsByCourse.get(r.courseCode).push(r);
  }

  // The source's rows of one (course, meetingType), ordered by the source
  // primary key so the ORDINAL is deterministic and a re-run is idempotent.
  const rowsByType = (courseCode) => {
    const byType = new Map();
    for (const r of (sourceRowsByCourse.get(courseCode) || [])) {
      if (!byType.has(r.meetingType)) byType.set(r.meetingType, []);
      byType.get(r.meetingType).push(r);
    }
    for (const list of byType.values()) list.sort((a, b) => a.requirementId.localeCompare(b.requirementId));
    return byType;
  };

  for (const [courseCode, courseSourceRows] of sourceRowsByCourse) {
    const targetDocs = targetRowsByCourse.get(courseCode) || [];
    const representability = cmrCourseRepresentability(courseCode, courseSourceRows, targetDocs);

    if (!representability.representable) {
      // HELD. Every source row and every target row of this course is reported,
      // with the exact loss named. Nothing is written and nothing is deleted.
      for (const r of courseSourceRows) {
        out.push(result('courseMeetingRequirements', `${courseCode}|${r.meetingType}|${r.requirementId}`, OUTCOME.CONFLICT, {
          doc: null,
          reason: `source row ${r.meetingType} ${r.sessionsPerWeek}x${r.periodsPerSession} cannot be represented in `
            + `the target without a row-level loss: ${representability.reason}`,
        }));
      }
      for (const doc of targetDocs) {
        out.push(result('courseMeetingRequirements', `${courseCode}|${doc.meetingType}`, OUTCOME.CONFLICT, {
          doc: null, existing: doc,
          reason: `the target holds a ${doc.meetingType} row for a course whose source requirement is `
            + `${[...new Set(courseSourceRows.map((r) => r.meetingType))].join(', ')}; the target row is PRESERVED `
            + `untouched (retyping it would be a reclassification) and the source's component cannot be added `
            + `without a row-level loss: ${representability.reason}`,
        }));
      }
      continue;
    }

    // REPRESENTABLE. Every source row is emitted. The first row of a type
    // takes the target's existing slot (and its EXISTING `_id` is preserved);
    // any further row of that type takes a deterministic ordinal id.
    const byType = rowsByType(courseCode);
    for (const [meetingType, typeRows] of byType) {
      const targetDoc = index.cmrByKey.get(`${courseCode}|${meetingType}`) || null;
      typeRows.forEach((r, i) => {
        const ordinal = i + 1;
        const key = ordinal === 1
          ? `${courseCode}|${meetingType}`
          : `${courseCode}|${meetingType}#${ordinal}`;
        const resolved = resolveCmrKey(
          courseCode, meetingType, typeRows, targetDoc, representability, ordinal,
        );
        // A value difference on an existing row is a REVIEWED UPDATE: the fields
        // are allowlisted (`sessionsPerWeek`, `periodsPerSession`) and the
        // document keeps the TARGET's own `_id`. It is applied BEFORE the
        // additional rows of the same course are inserted, so the course never
        // holds a weekly-period total the source did not agree to.
        const isUpdate = resolved.outcome === 'UPDATE';
        out.push(result('courseMeetingRequirements', key, isUpdate ? OUTCOME.UPDATE : resolved.outcome, {
          doc: resolved.doc,
          existing: targetDoc && ordinal === 1 ? targetDoc : null,
          changed: isUpdate && resolved.doc
            ? ['sessionsPerWeek', 'periodsPerSession']
              .filter((f) => Number(targetDoc[f]) !== Number(resolved.doc[f]))
            : [],
          reason: resolved.reason,
        }));
      });
    }
  }

  // Target CMR documents whose COURSE has no source requirement at all: a
  // genuinely target-only row (the target-only course CT-2234). It is reported
  // as target-only and preserved.
  const sourceCourseCodes = new Set(sourceRowsByCourse.keys());
  for (const [key, doc] of index.cmrByKey) {
    if (sourceCourseCodes.has(String(doc.courseCode))) continue;
    out.push(result('courseMeetingRequirements', key, OUTCOME.MATCH, {
      doc: null, existing: doc,
      reason: 'target-only requirement row for a course with no source requirement; PRESERVED untouched '
        + '(retyping it would be a reclassification)',
    }));
  }
  return out;
}

// ---------------------------------------------------------------------------
// The relationship model: source row -> target document id.
//
// Every cross-table reference in the plan is resolved through ONE map, built
// before the planners run. A planner therefore never guesses a referenced id:
// it looks the reference up, and when the reference cannot be resolved the
// record is DEFERRED with the reason, never written with a dangling key.
//
// The rules are:
//   * A target document that already exists keeps ITS OWN `_id`. A matched
//     document is never re-keyed.
//   * A new document gets a DETERMINISTIC id derived from the natural key, so
//     a re-run proposes exactly the same id and the migration is idempotent.
//   * Where the target's own convention differs from the derivation (the 14
//     seeded teaching assignments use `ta-<code>` rather than
//     `ta-<code>-<section>`), the EXISTING id wins.
// ---------------------------------------------------------------------------

/**
 * Build the source-row -> target-document-id maps for every relationship.
 *
 * @param {object} source the source rows
 * @param {object} index the built target index
 * @returns {object} the maps
 */
export function buildRelationshipMaps(source, index) {
  const courseCodeById = new Map((source.courses || []).map((c) => [String(c.course_id), String(c.course_code)]));
  const courseNameByCode = new Map((source.courses || []).map((c) => [String(c.course_code), String(c.course_name)]));
  const sectionNameById = new Map((source.sections || []).map((s) => [String(s.section_id), String(s.section_name)]));
  const staffNoById = new Map((source.staff || []).map((s) => [String(s.staff_id), String(s.staff_no)]));
  const staffNameByNo = new Map((source.staff || []).map((s) => [String(s.staff_no), String(s.staff_name)]));

  // The academic term: the source row resolves to the target's term document.
  const targetTermId = (() => {
    const terms = index.termsById ? [...index.termsById.values()] : [];
    if (terms.length === 1) return String(terms[0]._id);
    const active = (source.academic_terms || []).find((t) => String(t.status) === 'ACTIVE');
    if (!active) return null;
    const year = academicYear(String(active.academic_year));
    const match = terms.find((t) => Number(t.academicYear) === Number(year));
    return match ? String(match._id) : null;
  })();

  const termIdBySourceTerm = new Map();
  for (const t of source.academic_terms || []) {
    if (targetTermId) termIdBySourceTerm.set(String(t.term_id), targetTermId);
  }

  // Teaching assignments: resolved by the LOGICAL key (term, course, section).
  // The target's own `_id` wins when the record already exists.
  const taIdBySource = new Map();
  const taContextBySource = new Map();
  for (const a of source.teaching_assignments || []) {
    const code = courseCodeById.get(String(a.course_id));
    const section = sectionNameById.get(String(a.section_id));
    const staffNo = staffNoById.get(String(a.staff_id));
    if (!code || !section || !staffNo) continue;
    const triple = `${targetTermId || 'term-active'}|${code}|section-${section}`;
    const existing = index.taByTriple.get(triple);
    const id = existing ? String(existing._id) : teachingAssignmentId(code, section);
    taIdBySource.set(String(a.assignment_id), id);
    taContextBySource.set(String(a.assignment_id), {
      courseCode: code,
      courseName: courseNameByCode.get(code) || null,
      sectionName: section,
      sectionId: sectionId(section),
      staffNo,
      staffId: staffId(staffNo),
      staffName: staffNameByNo.get(staffNo) || null,
    });
  }

  // Teaching-assignment groups: identity is (term, course).
  const groupIdBySource = new Map();
  const groupContextBySource = new Map();
  for (const g of source.teaching_assignment_groups || []) {
    const code = courseCodeById.get(String(g.course_id));
    if (!code) continue;
    const term = termIdBySourceTerm.get(String(g.term_id)) || targetTermId || 'term-active';
    groupIdBySource.set(String(g.group_id), teachingAssignmentGroupId(code, term));
    groupContextBySource.set(String(g.group_id), { courseCode: code, termId: term });
  }

  // Time slots: the target's own id wins.
  const slotIdBySource = new Map();
  const slotBySource = new Map();
  for (const s of source.time_slots || []) {
    const periodNo = Number(s.period_no);
    const existing = (index.raw?.timeSlots || []).find((d) => Number(d.periodNo) === periodNo);
    const id = existing ? String(existing._id) : timeSlotId(periodNo);
    slotIdBySource.set(String(s.slot_id), id);
    slotBySource.set(String(s.slot_id), { id, periodNo });
  }

  // Generation sessions, class schedules, class sessions, attendance and
  // timetable lobbies: the target collections are EMPTY, so the source uuid IS
  // the target id. It is deterministic, traceable, and there is nothing to
  // preserve or re-key.
  const selfId = (rows, key) => {
    const m = new Map();
    for (const r of rows || []) m.set(String(r[key]), String(r[key]));
    return m;
  };

  return {
    targetTermId,
    termIdBySourceTerm,
    taIdBySource,
    taContextBySource,
    groupIdBySource,
    groupContextBySource,
    slotIdBySource,
    slotBySource,
    generationIdBySource: selfId(source.generation_sessions, 'generation_id'),
    scheduleIdBySource: selfId(source.class_schedules, 'schedule_id'),
    sessionIdBySource: selfId(source.class_sessions, 'session_id'),
    attendanceIdBySource: selfId(source.attendance, 'attendance_id'),
    lobbyIdBySource: selfId(source.timetable_lobbies, 'lobby_id'),
    courseCodeById,
    courseNameByCode,
    sectionNameById,
    staffNoById,
    staffNameByNo,
  };
}


/**
 * teachingAssignments -- decision D6 (OPEN).
 *
 * The source triples are all DISTINCT (212 of 212), so there is no source-side
 * collision. The complication is on the target side: its 14 existing documents
 * carry a partially different `staffId` for triples that also exist in the
 * source, and its `assignmentStatus` is PENDING while the source says ACTIVE.
 * Changing either is a replacement of an existing record, which needs an
 * approved policy -- so an overlap is staged as CONFLICT and reported per field.
 */
export function planTeachingAssignments(source, index) {
  const out = [];
  const courseCodeById = new Map((source.courses || []).map((c) => [String(c.course_id), String(c.course_code)]));
  const courseNameByCode = new Map((source.courses || []).map((c) => [String(c.course_code), String(c.course_name)]));
  const staffNoById = new Map((source.staff || []).map((s) => [String(s.staff_id), String(s.staff_no)]));
  const sectionNameById = new Map((source.sections || []).map((s) => [String(s.section_id), String(s.section_name)]));

  const seenTriples = new Set();
  for (const a of source.teaching_assignments || []) {
    const courseCode = courseCodeById.get(String(a.course_id));
    const sectionName = sectionNameById.get(String(a.section_id));
    const staffNo = staffNoById.get(String(a.staff_id));
    if (!courseCode || !sectionName || !staffNo) {
      out.push(result('teachingAssignments', String(a.assignment_id), OUTCOME.DEFER, {
        reason: 'assignment has an unresolvable course, section or staff reference',
      }));
      continue;
    }

    const triple = `term-active|${courseCode}|section-${sectionName}`;

    // A FOREIGN KEY must resolve before anything is proposed. The target has no
    // `section-CT` (decision D8), so a CT assignment would write a dangling
    // `sectionId`. It is DEFERRED, not inserted with an unresolved reference --
    // exactly as the students planner treats a CT student.
    if (!index.sections.has(sectionName)) {
      out.push(result('teachingAssignments', triple, OUTCOME.DEFER, {
        doc: {
          _id: teachingAssignmentId(courseCode, sectionName),
          courseCode, sectionName, staffNo,
        },
        reason: `assignment references section ${sectionName}, which the target does not have (open decision D8); `
          + 'writing it would create a dangling sectionId',
      }));
      continue;
    }

    if (seenTriples.has(triple)) {
      out.push(result('teachingAssignments', triple, OUTCOME.CONFLICT, {
        reason: 'two source assignments share this (term, course, section) triple; the target has no unique index so neither is dropped',
      }));
      continue;
    }
    seenTriples.add(triple);

    const existing = index.taByTriple.get(triple) || null;
    const doc = {
      // PRESERVE the target's own `_id` when the logical record already exists.
      //
      // The target's 14 existing assignments use the compact `ta-<courseCode>`
      // form (migration `005` seeded exactly one assignment per course, so the
      // section could be omitted). The derived form `ta-<courseCode>-<section>`
      // is for NEW records only. Minting a second id for a record that already
      // exists would create a DUPLICATE of the same logical entity, and the
      // `_id` difference is invisible to `diffFields` (which only compares
      // allowlisted fields), so it must be prevented explicitly.
      _id: existing ? String(existing._id) : teachingAssignmentId(courseCode, sectionName),
      courseId: courseId(courseCode),
      courseCode,
      courseName: courseNameByCode.get(courseCode) || null,
      sectionId: sectionId(sectionName),
      sectionName,
      staffId: staffId(staffNo),
      staffNo,
      termId: 'term-active',
      assignmentStatus: requireString(a.assignment_status, 'teaching_assignments.assignment_status'),
      assignedAt: bsonDateOrNull(a.assigned_at),
      assignedByStaffId: a.assigned_by_staff_id
        ? staffId(staffNoById.get(String(a.assigned_by_staff_id)) || '')
        : null,
      neonId: String(a.assignment_id),
    };

    if (!existing) {
      out.push(result('teachingAssignments', triple, OUTCOME.INSERT, { doc, reason: 'assignment absent from target' }));
      continue;
    }
    const changed = diffFields('teachingAssignments', doc, existing);
    const alsoDiffers = String(existing.staffNo) !== staffNo;
    out.push(changed.length || alsoDiffers
      ? result('teachingAssignments', triple, OUTCOME.CONFLICT, {
        doc, existing,
        changed: alsoDiffers ? [...new Set([...changed, 'staffNo'])] : changed,
        reason: `target already holds this assignment for a different record: `
          + `${alsoDiffers ? `target staff ${existing.staffNo} vs source staff ${staffNo}; ` : ''}`
          + `fields ${[...changed, ...(alsoDiffers ? ['staffNo'] : [])].join(', ')}. `
          + 'Replacing a seeded assignment requires an approved D6 collision strategy.',
      })
      : result('teachingAssignments', triple, OUTCOME.MATCH, { doc, existing, reason: 'assignment already agrees with the source' }));
  }

  // Target-only detection is by LOGICAL KEY, not by derived id.
  //
  // The previous version claimed a target document by the DERIVED id
  // `ta-<CODE>-<section>`. The target's 14 existing documents use the compact
  // `ta-<CODE>` form, so NONE of them was ever claimed -- every one was
  // additionally reported as "target-only", which is factually wrong (the source
  // DOES hold a record for that triple) and double-counted the same entity.
  //
  // The logical key is (term, course, section): it is the key the application
  // treats as unique (`TeachingAssignmentRepository.existsByTerm_TermIdAndCourse_CourseIdAndSection_SectionId`)
  // and it is what `index.taByTriple` is built on.
  const claimedTriples = new Set();
  for (const a of source.teaching_assignments || []) {
    const code = courseCodeById.get(String(a.course_id));
    const sec = sectionNameById.get(String(a.section_id));
    if (code && sec) claimedTriples.add(`term-active|${code}|section-${sec}`);
  }
  for (const d of index.taById.values()) {
    const key = `${d.termId}|${d.courseCode}|${d.sectionId}`;
    if (!claimedTriples.has(key)) {
      out.push(result('teachingAssignments', String(d._id), OUTCOME.MATCH, {
        doc: null, existing: d, reason: 'target-only assignment; PRESERVED untouched',
      }));
    }
  }
  return out;
}

/**
 * teachingAssignmentGroups and their members.
 *
 * IDENTITY is `(term_id, course_id)`, NOT `group_name`.
 *
 * `group_name` has no unique constraint, and it is an EDITABLE label: migration
 * `019b:125-127` renames a group in place ("Update group name"). Keying on it
 * would mean the same entity changed identity the moment somebody edited a
 * label. The application's own key is
 * `TeachingAssignmentGroupRepository.existsByTerm_TermIdAndCourse_CourseId`, and
 * migration `019b:84-86` selects a single `group_id` for a (term, course) pair.
 * The live data agrees: 0 (term, course) pairs carry more than one group.
 *
 * The group is still HELD (DEFER), because its members reference teaching
 * assignments whose own collision treatment is unresolved (D6), and because the
 * target has no collection for the members -- the faithful representation is an
 * embedded array on the group document, because the original model owns the
 * members (`TeachingAssignmentGroup.java:41-43`, `cascade = ALL,
 * orphanRemoval = true`) and cascades from both sides at the database level.
 */
export function planTeachingAssignmentGroups(source, index = null) {
  const out = [];
  const courseCodeById = new Map((source.courses || []).map((c) => [String(c.course_id), String(c.course_code)]));
  const sectionNameById = new Map((source.sections || []).map((s) => [String(s.section_id), String(s.section_name)]));
  const courseNameByCode = new Map((source.courses || []).map((c) => [String(c.course_code), String(c.course_name)]));
  const termIdByTermId = new Map((source.academic_terms || []).map((t) => [String(t.term_id), 'term-active']));
  const semesterNoByCourse = new Map((source.courses || []).map((c) => {
    const sem = (source.semesters || []).find((s) => String(s.semester_id) === String(c.semester_id));
    return [String(c.course_code), sem ? Number(sem.semester_no) : null];
  }));

  // assignment uuid -> the LOGICAL record it denotes, so a member can be
  // translated into the target id that document actually has, and the member
  // object's other fields can be derived.
  const assignmentTargetId = new Map();
  const assignmentContext = new Map();
  for (const a of source.teaching_assignments || []) {
    const code = courseCodeById.get(String(a.course_id));
    const section = sectionNameById.get(String(a.section_id));
    const staffNo = (source.staff || []).find((s) => String(s.staff_id) === String(a.staff_id));
    if (!code || !section || !staffNo) continue;
    const triple = `term-active|${code}|section-${section}`;
    // Prefer the target's OWN id for the record when it already exists; fall
    // back to the derived form for a record the target does not have yet.
    const existing = index && index.taByTriple ? index.taByTriple.get(triple) : null;
    // Will this assignment actually EXIST after the plan? A member must never
    // name an assignment id that the migration does not create. The check
    // mirrors the assignment planner's own blockers: a missing target section
    // (CT, decision D8) and a staff member the account policy holds (D7).
    let resolves = Boolean(existing);
    let heldReason = null;
    if (!resolves) {
      if (!index) {
        heldReason = 'no target index was provided, so membership resolution cannot be verified';
      } else if (!index.sections || !index.sections.has(section)) {
        heldReason = `section ${section} does not exist in the target (open decision D8)`;
      } else if (!index.staffByNo || !index.staffByNo.has(String(staffNo.staff_no))) {
        heldReason = `staff member ${staffNo.staff_no} is a source-only account that is held by the account policy (D7)`;
      } else {
        resolves = true;
      }
    }
    assignmentTargetId.set(String(a.assignment_id), existing ? String(existing._id) : teachingAssignmentId(code, section));
    assignmentContext.set(String(a.assignment_id), {
      staffId: staffId(String(staffNo.staff_no)),
      staffNo: String(staffNo.staff_no),
      staffName: staffNo.staff_name == null ? null : String(staffNo.staff_name),
      sectionId: sectionId(section),
      sectionName: section,
      resolves,
      heldReason,
    });
  }

  const membersByGroup = new Map();
  for (const m of source.teaching_assignment_group_members || []) {
    const gid = String(m.group_id);
    if (!membersByGroup.has(gid)) membersByGroup.set(gid, []);
    membersByGroup.get(gid).push(String(m.assignment_id));
  }

  // The identity is (term, course). Two groups for one (term, course) would
  // collide, and neither could be chosen without a rule.
  const seenIdentities = new Set();

  for (const g of source.teaching_assignment_groups || []) {
    const groupName = requireString(g.group_name, 'teaching_assignment_groups.group_name');
    const courseCode = courseCodeById.get(String(g.course_id)) || null;
    if (!courseCode) {
      out.push(result('teachingAssignmentGroups', groupName, OUTCOME.DEFER, {
        reason: `group "${groupName}" references a course that does not resolve`,
      }));
      continue;
    }

    const termId = termIdByTermId.get(String(g.term_id)) || 'term-active';
    const identity = `${termId}|${courseCode}`;

    if (seenIdentities.has(identity)) {
      out.push(result('teachingAssignmentGroups', identity, OUTCOME.CONFLICT, {
        reason: `two source groups share the (term, course) identity ${identity}; that pair is the group's key `
          + '(TeachingAssignmentGroupRepository.existsByTerm_TermIdAndCourse_CourseId) and the target has no unique '
          + 'index, so neither is dropped',
      }));
      continue;
    }
    seenIdentities.add(identity);

    // The members are EMBEDDED OBJECTS, not bare ids. The application reads
    // `g.members.map((m) => m.staffId)` and `m.sectionId`, and the group
    // document IS the owner of the relationship (`TeachingAssignmentGroup.java:41-43`,
    // `cascade = ALL, orphanRemoval = true`; the database cascades from both
    // sides too). The source join table carries only (group_id, assignment_id),
    // so every other member field is DERIVED from the assignment.
    const members = [];
    let heldMembers = 0;
    for (const assignmentId of (membersByGroup.get(String(g.group_id)) || [])) {
      const ctx = assignmentContext.get(assignmentId);
      const translated = assignmentTargetId.get(assignmentId);
      if (!ctx) {
        // An unresolvable member keeps its source uuid rather than being
        // dropped -- dropping it would silently lose a membership. It is
        // marked HELD so no reader mistakes the id for a target document.
        heldMembers += 1;
        members.push({
          assignmentId: translated || assignmentId,
          resolution: 'HELD',
          heldReason: 'the referenced teaching assignment does not resolve to a source course/section/staff row',
        });
        continue;
      }
      const member = {
        assignmentId: translated || assignmentId,
        staffId: ctx.staffId,
        staffNo: ctx.staffNo,
        staffName: ctx.staffName,
        sectionId: ctx.sectionId,
        sectionName: ctx.sectionName,
      };
      if (!ctx.resolves) {
        // The assignment itself is held (missing target section, held staff
        // account, ...). Keep every derivable field, but never present the id
        // as if the target already has -- or will have -- that assignment.
        heldMembers += 1;
        member.resolution = 'HELD';
        member.heldReason = ctx.heldReason;
      }
      members.push(member);
    }

    const doc = {
      _id: teachingAssignmentGroupId(courseCode, termId),
      groupName,
      courseId: courseId(courseCode),
      courseCode,
      courseName: courseNameByCode.get(courseCode) || null,
      semesterNo: semesterNoByCourse.get(courseCode) ?? null,
      termId,
      members,
      neonId: String(g.group_id),
    };
    out.push(result('teachingAssignmentGroups', identity, OUTCOME.DEFER, {
      doc,
      reason: 'group membership references teaching assignments whose own collision treatment is unresolved (D6); '
        + 'the target also has no collection for the members, and the original model owns them on the group '
        + '(cascade = ALL, orphanRemoval = true), so the members must be an embedded array on this document'
        + (heldMembers > 0
          ? `; ${heldMembers} of ${members.length} member(s) reference an assignment that is itself held and are marked HELD`
          : ''),
    }));
  }
  return out;
}

// ---------------------------------------------------------------------------
// The operational tables: generation sessions, class schedules, class sessions,
// attendance and timetable lobbies.
//
// These were previously DEFERRED under D9 with the reason "no resolver, no
// consumer and no relationship transform exists for it". That reason is no
// longer true: the Next.js application implements routes for every one of
// them (`app/api/generations/*` reads generationSessions in 10 route files,
// `app/api/schedules/*` reads classSchedules in 11, and so on). The data was
// always real; only the resolver was missing.
//
// Each resolver below is fully determined by the source rows plus the
// relationship model. Nothing is invented: the denormalised display fields
// the application reads are DERIVED from the source's foreign keys, and the
// fields the source has no concept of (a room) stay null.
// ---------------------------------------------------------------------------

/** generationSessions: { _id, termId, generatedByStaffId, status, ... , scope, failureReport } */
export function planGenerationSessions(source, index, rel) {
  const out = [];
  for (const g of source.generation_sessions || []) {
    const termId = rel.termIdBySourceTerm.get(String(g.term_id)) || null;
    const staffNo = rel.staffNoById.get(String(g.generated_by_staff_id)) || null;
    if (!termId || !staffNo) {
      out.push(result('generationSessions', String(g.generation_id), OUTCOME.DEFER, {
        reason: `generation session references ${termId ? 'a staff member' : 'a term'} that does not resolve`,
      }));
      continue;
    }

    // The source stores the scope as a JSON STRING. The application reads an
    // embedded object, so it is parsed here. The source's extra fields
    // (examTypeId, autoBindCurriculum) are NOT representable in the
    // application's shape, so they are preserved beside it in `scopeMeta`
    // rather than dropped.
    let scope = null;
    let scopeMeta = null;
    if (g.scope_json != null && String(g.scope_json).trim() !== '') {
      let parsed = null;
      try {
        parsed = JSON.parse(String(g.scope_json));
      } catch {
        out.push(result('generationSessions', String(g.generation_id), OUTCOME.DEFER, {
          reason: 'the generation scope is not valid JSON and cannot be migrated without guessing',
        }));
        continue;
      }
      const semesters = Array.isArray(parsed.semesters) ? parsed.semesters : [];
      scope = {};
      for (const s of semesters) {
        const semester = (source.semesters || []).find((x) => String(x.semester_id) === String(s.semesterId));
        const key = semester ? semesterId(Number(semester.semester_no)) : String(s.semesterId);
        const sectionIds = (s.sectionIds || []).map((sid) => {
          const sec = (source.sections || []).find((x) => String(x.section_id) === String(sid));
          return sec ? sectionId(String(sec.section_name)) : null;
        }).filter(Boolean);
        scope[key] = sectionIds;
      }
      const meta = {};
      if (parsed.examTypeId) meta.examTypeId = parsed.examTypeId;
      if (parsed.autoBindCurriculum !== undefined) meta.autoBindCurriculum = parsed.autoBindCurriculum;
      scopeMeta = Object.keys(meta).length ? meta : null;
    }

    const doc = {
      _id: String(g.generation_id),
      termId,
      generatedByStaffId: staffId(staffNo),
      status: requireString(g.status, 'generation_sessions.status'),
      startedAt: bsonDateOrNull(g.started_at),
      publishedAt: bsonDateOrNull(g.published_at),
      finishedAt: bsonDateOrNull(g.finished_at),
      createdAt: bsonDateOrNull(g.created_at),
      scope,
      failureReport: g.failure_report == null ? null : String(g.failure_report),
    };
    if (scopeMeta) doc.scopeMeta = scopeMeta;

    const existing = index.raw?.generationSessions?.find((d) => String(d._id) === doc._id) || null;
    if (existing) {
      const changed = diffAllFields(doc, existing);
      out.push(changed.length
        ? result('generationSessions', String(g.generation_id), OUTCOME.CONFLICT, {
          doc, existing, changed, reason: `generation session differs on: ${changed.join(', ')}`,
        })
        : result('generationSessions', String(g.generation_id), OUTCOME.MATCH, {
          doc, existing, reason: 'generation session already agrees with the source',
        }));
      continue;
    }
    out.push(result('generationSessions', String(g.generation_id), OUTCOME.INSERT, {
      doc, reason: 'generation session absent from target',
    }));
  }
  return out;
}

/** classSchedules: the denormalised display fields the application reads. */
export function planClassSchedules(source, index, rel) {
  const out = [];
  const semesterNoByCourse = new Map((source.courses || []).map((c) => {
    const sem = (source.semesters || []).find((s) => String(s.semester_id) === String(c.semester_id));
    return [String(c.course_code), sem ? Number(sem.semester_no) : null];
  }));

  for (const cs of source.class_schedules || []) {
    const generationId = rel.generationIdBySource.get(String(cs.generation_id)) || null;
    if (!generationId) {
      out.push(result('classSchedules', String(cs.schedule_id), OUTCOME.DEFER, {
        reason: 'the schedule references a generation session that does not resolve',
      }));
      continue;
    }

    // The term comes from the generation session, not from the schedule.
    const gen = (source.generation_sessions || []).find((g) => String(g.generation_id) === String(cs.generation_id));
    const termId = gen ? (rel.termIdBySourceTerm.get(String(gen.term_id)) || null) : null;
    if (!termId) {
      out.push(result('classSchedules', String(cs.schedule_id), OUTCOME.DEFER, {
        reason: 'the schedule term does not resolve through its generation session',
      }));
      continue;
    }

    const startSlot = rel.slotBySource.get(String(cs.start_slot_id));
    const endSlot = rel.slotBySource.get(String(cs.end_slot_id));
    if (!startSlot || !endSlot) {
      out.push(result('classSchedules', String(cs.schedule_id), OUTCOME.DEFER, {
        reason: 'the schedule references a time slot that does not resolve',
      }));
      continue;
    }

    // Exactly one of the two owners, never both and never neither (the source
    // CHECK constraint enforces this).
    const taId = rel.taIdBySource.get(String(cs.teaching_assignment_id)) || null;
    const groupId = rel.groupIdBySource.get(String(cs.teaching_group_id)) || null;
    const typed = requireString(cs.schedule_type, 'class_schedules.schedule_type');
    if (typed === 'COURSE' && !taId && !groupId) {
      out.push(result('classSchedules', String(cs.schedule_id), OUTCOME.DEFER, {
        reason: 'a COURSE schedule must reference exactly one of a teaching assignment or a group',
      }));
      continue;
    }
    if (typed !== 'COURSE' && (taId || groupId)) {
      out.push(result('classSchedules', String(cs.schedule_id), OUTCOME.DEFER, {
        reason: `a ${typed} schedule must not reference a teaching assignment or a group`,
      }));
      continue;
    }

    // The display fields are DERIVED from the owning assignment or group.
    const ctx = taId ? rel.taContextBySource.get(String(cs.teaching_assignment_id)) : null;
    const groupMembers = groupId
      ? (() => {
        const g = (source.teaching_assignment_groups || []).find((x) => String(x.group_id) === String(cs.teaching_group_id));
        if (!g) return [];
        const memberIds = (source.teaching_assignment_group_members || [])
          .filter((m) => String(m.group_id) === String(g.group_id))
          .map((m) => rel.taContextBySource.get(String(m.assignment_id)))
          .filter(Boolean);
        return memberIds;
      })()
      : [];
    const contexts = ctx ? [ctx] : groupMembers;
    const sectionIds = [...new Set(contexts.map((c) => c.sectionId))];
    const sectionNames = [...new Set(contexts.map((c) => c.sectionName))];
    const staffIds = [...new Set(contexts.map((c) => c.staffId))];
    const staffNames = [...new Set(contexts.map((c) => c.staffName).filter(Boolean))];
    const courseCode = contexts.length ? contexts[0].courseCode : null;

    const doc = {
      _id: String(cs.schedule_id),
      generationId,
      termId,
      teachingAssignmentId: taId,
      teachingGroupId: groupId,
      dayOfWeek: requireNumber(cs.day_of_week, 'class_schedules.day_of_week'),
      startSlotId: startSlot.id,
      endSlotId: endSlot.id,
      scheduleStatus: cs.schedule_status == null ? null : String(cs.schedule_status),
      scheduleType: typed,
      meetingType: cs.meeting_type == null ? null : String(cs.meeting_type),
      // The source has NO room concept at all. The field stays null: it is
      // never invented.
      roomId: null,
      roomNumber: null,
      building: null,
      courseCode,
      courseName: courseCode ? (rel.courseNameByCode.get(courseCode) || null) : null,
      sectionName: sectionNames.length === 1 ? sectionNames[0] : null,
      sectionIds,
      sections: sectionNames,
      staffName: staffNames.length === 1 ? staffNames[0] : null,
      staffIds,
      staffNames,
      semesterNo: courseCode ? (semesterNoByCourse.get(courseCode) ?? null) : null,
      startPeriodNo: startSlot.periodNo,
      endPeriodNo: endSlot.periodNo,
      createdAt: bsonDateOrNull(cs.created_at),
    };

    const existing = index.raw?.classSchedules?.find((d) => String(d._id) === doc._id) || null;
    if (existing) {
      const changed = diffAllFields(doc, existing);
      out.push(changed.length
        ? result('classSchedules', String(cs.schedule_id), OUTCOME.CONFLICT, {
          doc, existing, changed, reason: `schedule differs on: ${changed.join(', ')}`,
        })
        : result('classSchedules', String(cs.schedule_id), OUTCOME.MATCH, {
          doc, existing, reason: 'schedule already agrees with the source',
        }));
      continue;
    }
    out.push(result('classSchedules', String(cs.schedule_id), OUTCOME.INSERT, {
      doc, reason: 'schedule absent from target',
    }));
  }
  return out;
}

/** classSessions: { _id, scheduleId, termId, sessionDate, sessionStatus, startedAt, endedAt } */
export function planClassSessions(source, index, rel) {
  const out = [];
  for (const cs of source.class_sessions || []) {
    const scheduleId = rel.scheduleIdBySource.get(String(cs.schedule_id)) || null;
    const schedule = (source.class_schedules || []).find((s) => String(s.schedule_id) === String(cs.schedule_id));
    const gen = schedule
      ? (source.generation_sessions || []).find((g) => String(g.generation_id) === String(schedule.generation_id))
      : null;
    const termId = gen ? (rel.termIdBySourceTerm.get(String(gen.term_id)) || null) : null;
    if (!scheduleId || !termId) {
      out.push(result('classSessions', String(cs.session_id), OUTCOME.DEFER, {
        reason: 'the class session references a schedule whose term does not resolve',
      }));
      continue;
    }
    const doc = {
      _id: String(cs.session_id),
      scheduleId,
      termId,
      sessionDate: dateOnly(cs.session_date),
      sessionStatus: requireString(cs.session_status, 'class_sessions.session_status'),
      startedAt: bsonDateOrNull(cs.started_at),
      endedAt: bsonDateOrNull(cs.ended_at),
    };
    const existing = index.raw?.classSessions?.find((d) => String(d._id) === doc._id) || null;
    if (existing) {
      const changed = diffAllFields(doc, existing);
      out.push(changed.length
        ? result('classSessions', String(cs.session_id), OUTCOME.CONFLICT, {
          doc, existing, changed, reason: `class session differs on: ${changed.join(', ')}`,
        })
        : result('classSessions', String(cs.session_id), OUTCOME.MATCH, {
          doc, existing, reason: 'class session already agrees with the source',
        }));
      continue;
    }
    out.push(result('classSessions', String(cs.session_id), OUTCOME.INSERT, {
      doc, reason: 'class session absent from target',
    }));
  }
  return out;
}

/** attendance: { _id, sessionId, scheduleId, termId, studentId, ... } */
export function planAttendance(source, index, rel) {
  const out = [];
  for (const a of source.attendance || []) {
    const sessionId = rel.sessionIdBySource.get(String(a.session_id)) || null;
    const session = (source.class_sessions || []).find((s) => String(s.session_id) === String(a.session_id));
    const schedule = session
      ? (source.class_schedules || []).find((s) => String(s.schedule_id) === String(session.schedule_id))
      : null;
    const gen = schedule
      ? (source.generation_sessions || []).find((g) => String(g.generation_id) === String(schedule.generation_id))
      : null;
    const termId = gen ? (rel.termIdBySourceTerm.get(String(gen.term_id)) || null) : null;
    const student = (source.students || []).find((s) => String(s.student_id) === String(a.student_id));
    const markedBy = a.marked_by_staff_id
      ? (source.staff || []).find((s) => String(s.staff_id) === String(a.marked_by_staff_id))
      : null;

    if (!sessionId || !termId || !student) {
      out.push(result('attendance', String(a.attendance_id), OUTCOME.DEFER, {
        reason: 'the attendance row references a session, term or student that does not resolve',
      }));
      continue;
    }

    const startSlot = a.attendance_start_slot_id
      ? rel.slotIdBySource.get(String(a.attendance_start_slot_id)) || null
      : null;
    const endSlot = a.attendance_end_slot_id
      ? rel.slotIdBySource.get(String(a.attendance_end_slot_id)) || null
      : null;

    const doc = {
      _id: String(a.attendance_id),
      sessionId,
      scheduleId: rel.scheduleIdBySource.get(String(session.schedule_id)) || null,
      termId,
      studentId: studentId(String(student.roll_no)),
      attendanceStatus: requireString(a.attendance_status, 'attendance.attendance_status'),
      remark: a.remark == null ? null : String(a.remark),
      markedAt: bsonDateOrNull(a.marked_at),
      markedByStaffId: markedBy ? staffId(String(markedBy.staff_no)) : null,
      attendanceStartSlotId: startSlot,
      attendanceEndSlotId: endSlot,
    };
    const existing = index.raw?.attendance?.find((d) => String(d._id) === doc._id) || null;
    if (existing) {
      const changed = diffAllFields(doc, existing);
      out.push(changed.length
        ? result('attendance', String(a.attendance_id), OUTCOME.CONFLICT, {
          doc, existing, changed, reason: `attendance differs on: ${changed.join(', ')}`,
        })
        : result('attendance', String(a.attendance_id), OUTCOME.MATCH, {
          doc, existing, reason: 'attendance already agrees with the source',
        }));
      continue;
    }
    out.push(result('attendance', String(a.attendance_id), OUTCOME.INSERT, {
      doc, reason: 'attendance row absent from target',
    }));
  }
  return out;
}

/** timetableLobbies: members embedded, as the application expects. */
export function planTimetableLobbies(source, index, rel) {
  const out = [];
  const membersByLobby = new Map();
  for (const m of source.timetable_lobby_members || []) {
    const lid = String(m.lobby_id);
    if (!membersByLobby.has(lid)) membersByLobby.set(lid, []);
    membersByLobby.get(lid).push(m);
  }

  for (const l of source.timetable_lobbies || []) {
    const termId = rel.termIdBySourceTerm.get(String(l.term_id)) || null;
    const leaderNo = rel.staffNoById.get(String(l.leader_staff_id)) || null;
    if (!termId || !leaderNo) {
      out.push(result('timetableLobbies', String(l.lobby_id), OUTCOME.DEFER, {
        reason: 'the lobby references a term or a leader that does not resolve',
      }));
      continue;
    }
    const members = [];
    for (const m of (membersByLobby.get(String(l.lobby_id)) || [])) {
      const staff = (source.staff || []).find((s) => String(s.staff_id) === String(m.staff_id));
      if (!staff) {
        members.push({ memberId: String(m.member_id) });
        continue;
      }
      const unitCode = (source.organizational_units || [])
        .find((u) => String(u.unit_id) === String(staff.unit_id));
      const targetUnit = unitCode ? (index.unitsByCode.get(resolveUnit(String(unitCode.unit_code)).target) || null) : null;
      members.push({
        memberId: String(m.member_id),
        staffId: staffId(String(staff.staff_no)),
        staffNo: String(staff.staff_no),
        staffName: staff.staff_name == null ? null : String(staff.staff_name),
        unitName: targetUnit ? String(targetUnit.unitName) : (unitCode ? String(unitCode.unit_name) : null),
        invitedAt: bsonDateOrNull(m.invited_at),
        joinedAt: bsonDateOrNull(m.joined_at),
      });
    }

    const doc = {
      _id: String(l.lobby_id),
      termId,
      leaderStaffId: staffId(leaderNo),
      status: requireString(l.status, 'timetable_lobbies.status'),
      generationId: l.generation_id ? (rel.generationIdBySource.get(String(l.generation_id)) || null) : null,
      createdAt: bsonDateOrNull(l.created_at),
      members,
    };
    const existing = index.raw?.timetableLobbies?.find((d) => String(d._id) === doc._id) || null;
    if (existing) {
      const changed = diffAllFields(doc, existing);
      out.push(changed.length
        ? result('timetableLobbies', String(l.lobby_id), OUTCOME.CONFLICT, {
          doc, existing, changed, reason: `lobby differs on: ${changed.join(', ')}`,
        })
        : result('timetableLobbies', String(l.lobby_id), OUTCOME.MATCH, {
          doc, existing, reason: 'lobby already agrees with the source',
        }));
      continue;
    }
    out.push(result('timetableLobbies', String(l.lobby_id), OUTCOME.INSERT, {
      doc, reason: 'lobby absent from target',
    }));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Out-of-scope collections: recorded, never silently omitted
// ---------------------------------------------------------------------------

/**
 * Collections the operator deferred (decision D9). They are reported so the
 * final tally can never imply "nothing was left behind".
 *
 * ONE row per deferred table, carrying the source row count, rather than one row
 * per source record: the point is that the operator can SEE the volume being
 * deferred, and materialising 1380 `classSchedules` placeholders would bury that
 * signal in noise. The count is the evidence.
 *
 * @param {Record<string, object[]>} source full source rows (offline fixtures)
 * @param {Record<string, number>} [counts] source row count per deferred table
 */
export function planDeferred(source, counts = null) {
  const out = [];
  for (const d of DEFERRED_SOURCE_READS) {
    const { table, collection } = d;
    // Prefer the explicit count map; fall back to the loaded rows when a caller
    // passed full rows (e.g. an offline fixture).
    const n = counts && counts[table] != null
      ? Number(counts[table])
      : (Array.isArray(source[table]) ? source[table].length : 0);
    if (n === 0 && !d.reason) continue;
    const reason = d.reason
      ? `${d.reason}; ${n} source row(s) held`
      : `deferred by decision D9: no resolver, no consumer and no relationship transform exists for ${collection}; `
        + `${n} source row(s) held`;
    out.push(result(collection || `deferred:${table}`, `deferred:${table}`, OUTCOME.DEFER, { reason }));
  }
  return out;
}

/**
 * Source tables that are EXCLUDED from the migration entirely.
 *
 * Every excluded table is reported, so a reader can tell "deliberately excluded,
 * and here is why" apart from "not looked at". Each row carries the reason and
 * the target collection whose absence is asserted.
 *
 * @param {Array<{table:string, collection:string, reason:string}>} [excluded]
 * @returns {Array}
 */
export function planExcluded(excluded = null) {
  const list = excluded || EXCLUDED_SOURCE_TABLES;
  const out = [];
  for (const e of list) {
    out.push(result(e.collection, `excluded:${e.table}`, OUTCOME.DEFER, {
      reason: `source table ${e.table} is EXCLUDED from the migration: ${e.reason}`,
    }));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Full plan
// ---------------------------------------------------------------------------

/**
 * Referential integrity map: which fields of a planned document are foreign keys
 * to which collection.
 *
 * WHY THIS EXISTS. A planner can resolve its own references correctly and still
 * emit a key that points at a document that will never exist -- e.g. a teaching
 * assignment whose staff member is DEFERRED (a source-only user with no target
 * account). Each planner cannot see the others' outcomes, so the guarantee is
 * enforced ONCE, here, after every planner has run.
 *
 * The map is derived from the ORIGINAL Spring Boot entity model and the live
 * foreign keys (50 of them), restricted to the collections the reconciler
 * writes. Every `@JoinColumn` of a planned collection is represented.
 *
 * `unitId` is included, and the note is worth stating plainly: the target's
 * `organizationalUnits._id` values are TARGET-GENERATED uuids that do NOT
 * appear in the live source. The join is by `unit_code` through the crosswalk
 * (see `derive.mjs` `UNIT_CODE_MAP`), so a planned `unitId` must equal a real
 * target `organizationalUnits._id` -- it is never copied from the source.
 */
const REFERENCE_FIELDS = Object.freeze({
  courses: { unitId: 'organizationalUnits', majorId: 'majors', semesterId: 'semesters' },
  majors: { unitId: 'organizationalUnits' },
  staff: { unitId: 'organizationalUnits', userId: 'users' },
  students: { userId: 'users', majorId: 'majors', semesterId: 'semesters', sectionId: 'sections', termId: 'academicTerms' },
  staffPositionAssignments: { staffId: 'staff', positionId: 'positions' },
  courseMeetingRequirements: { courseId: 'courses' },
  teachingAssignments: {
    courseId: 'courses', sectionId: 'sections', staffId: 'staff', termId: 'academicTerms',
    assignedByStaffId: 'staff',
  },
  teachingAssignmentGroups: { courseId: 'courses', termId: 'academicTerms' },
});

/**
 * Array-valued references: a field that holds a LIST of ids in another
 * collection.
 *
 * `teaching_assignment_group_members` is the one such relationship in the
 * original model: a group owns an ordered set of assignments. The target has
 * no members collection, so the group document carries the members inline as
 * `members[]` OBJECTS (`{ assignmentId, staffId, ... }`), which makes the
 * `assignmentId` inside each object a reference that must resolve like any
 * other.
 */
const ARRAY_REFERENCE_FIELDS = Object.freeze({
  teachingAssignmentGroups: {
    members: { collection: 'teachingAssignments', idKey: 'assignmentId' },
  },
});

/**
 * Demote any INSERT/UPDATE whose foreign keys do not resolve to a document that
 * exists or is planned. A dangling reference is a DEFER with a precise reason,
 * never a write.
 *
 * Only INSERT and UPDATE are inspected: MATCH writes nothing, and CONFLICT/DEFER
 * are already held. The demotion preserves the intended document so the record
 * still shows exactly what WOULD have been written.
 *
 * @param {Array} records
 * @param {object} targetDocs
 * @returns {Array} records, with unresolved references demoted
 */
export function enforceReferentialIntegrity(records, targetDocs) {
  // The set of _ids that WILL exist after the plan: everything already in the
  // target, plus everything this plan inserts.
  const willExist = {};
  for (const [name, docs] of Object.entries(targetDocs || {})) {
    willExist[name] = new Set((docs || []).map((d) => String(d._id)));
  }
  for (const r of records) {
    if (r.doc && r.doc._id != null) {
      (willExist[r.collection] ||= new Set()).add(String(r.doc._id));
    }
  }

  return records.map((r) => {
    if (!r.doc || (r.outcome !== OUTCOME.INSERT && r.outcome !== OUTCOME.UPDATE)) return r;
    const map = REFERENCE_FIELDS[r.collection];
    const arrayMap = ARRAY_REFERENCE_FIELDS[r.collection];

    for (const [field, refCollection] of Object.entries(map || {})) {
      const value = r.doc[field];
      if (value == null) continue;
      const resolves = willExist[refCollection]?.has(String(value)) ?? false;
      // A self-reference (the doc's own _id) is not a foreign key.
      if (resolves || String(r.doc._id) === String(value)) continue;
      return result(r.collection, r.key, OUTCOME.DEFER, {
        doc: r.doc,
        reason: `${r.collection}.${field} references ${refCollection} id ${value}, which does not exist in the `
          + 'target and is not created by this plan; writing it would leave a dangling reference',
      });
    }

    for (const [field, spec] of Object.entries(arrayMap || {})) {
      const value = r.doc[field];
      if (value == null) continue;
      if (!Array.isArray(value)) continue;
      const refCollection = typeof spec === 'string' ? spec : spec.collection;
      const idKey = typeof spec === 'string' ? null : spec.idKey;
      for (const item of value) {
        if (item == null) continue;
        // An embedded member object carries its reference under `idKey`; a
        // bare array carries the id itself.
        const refId = idKey && typeof item === 'object' ? item[idKey] : item;
        if (refId == null) {
          return result(r.collection, r.key, OUTCOME.DEFER, {
            doc: r.doc,
            reason: `${r.collection}.${field} contains a member with no ${idKey || 'id'}, so its `
              + `${refCollection} reference cannot be verified; writing it would leave a dangling reference`,
          });
        }
        const resolves = willExist[refCollection]?.has(String(refId)) ?? false;
        if (resolves) continue;
        return result(r.collection, r.key, OUTCOME.DEFER, {
          doc: r.doc,
          reason: `${r.collection}.${field} contains ${refCollection} id ${refId}, which does not exist in the `
            + 'target and is not created by this plan; writing it would leave a dangling reference',
        });
      }
    }
    return r;
  });
}

/**
 * Build the complete reconciliation plan.
 *
 * @param {object} sourceRows every source table keyed by table name
 * @param {object} targetDocs every target collection keyed by collection name
 * @param {{deferredCounts?:Record<string,number>}} [options]
 * @returns {{records:Array, byCollection:object, totals:object}}
 */
export function buildPlan(sourceRows, targetDocs, options = {}) {
  const index = buildTargetIndex(targetDocs);

  // A CT section is only usable by dependents if a decision enables it; the
  // planner must not assume it, so the planned set is derived, not hard-coded.
  const plannedSectionIds = new Set();
  for (const s of sourceRows.sections || []) {
    const name = String(s.section_name);
    if (!index.sections.has(name) && name !== 'CT') plannedSectionIds.add(name);
  }

  // The source's major/unit resolution needs the unit-code lookup.
  const src = {
    ...sourceRows,
    unitCodeByUnitId: new Map((sourceRows.organizational_units || []).map((u) => [String(u.unit_id), String(u.unit_code)])),
  };

  // The relationship model: every source row's TARGET id, resolved once so no
  // planner has to guess a referenced id.
  const rel = buildRelationshipMaps(src, index);

  const planned = [
    ...planRoles(src, index),
    ...planPositions(src, index),
    ...planSemesters(src, index),
    ...planSections(src, index),
    ...planMajors(src, index),
    ...planExamTypes(src, index),
    ...planAcademicTerms(src, index),
    ...planOrganizationalUnits(src, index),
    ...planUsers(src, index),
    ...planStaff(src, index),
    ...planStudents(src, index, { plannedSectionIds }),
    ...planCourses(src, index),
    ...planTimeSlots(src, index),
    ...planStaffPositionAssignments(src, index),
    ...planCourseMeetingRequirements(src, index),
    ...planTeachingAssignments(src, index),
    ...planTeachingAssignmentGroups(src, index),
    // The operational tables. Parents first: generations reference the term and
    // the staff, schedules reference generations, assignments and groups,
    // sessions reference schedules, attendance references sessions.
    ...planGenerationSessions(src, index, rel),
    ...planClassSchedules(src, index, rel),
    ...planClassSessions(src, index, rel),
    ...planAttendance(src, index, rel),
    ...planTimetableLobbies(src, index, rel),
    ...planDeferred(src, options.deferredCounts || null),
    ...planExcluded(options.excludedTables || null),
  ];

  // Enforce referential integrity ONCE, across every planner's output, so a
  // document can never be proposed with a foreign key that will not resolve.
  const records = enforceReferentialIntegrity(planned, targetDocs);

  const byCollection = {};
  const totals = Object.fromEntries(CLASSES.map((c) => [c, 0]));
  for (const r of records) {
    if (!byCollection[r.collection]) {
      byCollection[r.collection] = Object.fromEntries(CLASSES.map((c) => [c, 0]));
      byCollection[r.collection]._total = 0;
    }
    byCollection[r.collection][r.outcome] += 1;
    byCollection[r.collection]._total += 1;
    totals[r.outcome] += 1;
  }

  return { records, byCollection, totals, index };
}

/**
 * Split a plan into the operations an executor may actually perform.
 *
 * INSERTS are returned only for collections the operator's allowlist already
 * covers, and are de-duplicated by `_id`: a plan that proposes the same `_id`
 * twice is a bug, not a batch, and must fail rather than silently drop one.
 *
 * `operations` is the ORDERED list a runner must execute. Within a collection
 * the UPDATES come before the INSERTS, and that ordering is not cosmetic: a
 * course meeting requirement's additional row (for example
 * `cmr-CS-3124-LECTURE-2`) may only be inserted AFTER the existing row has
 * been updated to the source's value. Inserting first would leave the course
 * holding 2 + 2 = 4 weekly periods where the source agreed to 2 + 2, or 4 + 2 = 6
 * where the source agreed to 4 -- the target would then schedule periods the
 * source never agreed to.
 */
export function executableOperations(plan, allowed = COLLECTION_POLICY.map((p) => p.collection)) {
  const inserts = [];
  const updates = [];
  const skipped = [];
  const seenInsertIds = new Set();
  const collisions = [];

  for (const r of plan.records) {
    if (!allowed.includes(r.collection)) {
      if (r.outcome === OUTCOME.INSERT || r.outcome === OUTCOME.UPDATE) {
        skipped.push({ ...r, reason: `${r.collection} is not in the operator allowlist` });
      }
      continue;
    }
    if (r.outcome === OUTCOME.INSERT) {
      const id = r.doc && r.doc._id;
      if (id == null) {
        skipped.push({ ...r, reason: 'insert proposal has no _id and cannot be deduplicated safely' });
        continue;
      }
      if (seenInsertIds.has(String(id))) {
        collisions.push({ ...r, reason: `duplicate proposed _id ${id}` });
        continue;
      }
      seenInsertIds.add(String(id));
      inserts.push(r);
    } else if (r.outcome === OUTCOME.UPDATE) {
      const bad = (r.changedFields || []).filter((f) => !isUpdatable(r.collection, f));
      if (bad.length > 0) {
        skipped.push({ ...r, reason: `update touches fields outside the allowlist: ${bad.join(', ')}` });
        continue;
      }
      updates.push(r);
    }
  }

  // The ordered list: UPDATES first, then INSERTS, per collection.
  const byCollection = new Map();
  for (const r of updates) {
    if (!byCollection.has(r.collection)) byCollection.set(r.collection, []);
    byCollection.get(r.collection).push({ kind: 'update', record: r });
  }
  for (const r of inserts) {
    if (!byCollection.has(r.collection)) byCollection.set(r.collection, []);
    byCollection.get(r.collection).push({ kind: 'insert', record: r });
  }
  const operations = [];
  for (const collection of [...byCollection.keys()].sort()) {
    for (const op of byCollection.get(collection)) operations.push({ collection, ...op });
  }

  return { inserts, updates, skipped, collisions, operations };
}

export { slugify, cmrId };

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

/**
 * Render a plan as plain text lines. Counts, keys and REASONS only -- never a
 * document body, because a plan of 312 users would otherwise print PII into a
 * log. `includeRecords` opts into per-record lines, which are still limited to
 * collection, key, outcome, the NAMES of changed fields, and the reason.
 *
 * The record key for `users` IS an email address, so every key and reason is
 * passed through `scrub` before it is printed: a plan rendered to a terminal or
 * a CI log must never emit an address or a connection string.
 *
 * @param {ReturnType<typeof buildPlan>} plan
 * @param {{includeRecords?:boolean, onlyProblems?:boolean, scrub?:(s:string)=>string}} [options]
 * @returns {string[]}
 */
export function renderPlan(plan, options = {}) {
  const scrub = options.scrub || ((s) => String(s));
  const lines = [];
  lines.push(`TOTALS  insert=${plan.totals.INSERT} match=${plan.totals.MATCH} `
    + `update=${plan.totals.UPDATE} conflict=${plan.totals.CONFLICT} defer=${plan.totals.DEFER} `
    + `(records=${plan.records.length})`);
  lines.push('');
  lines.push(`${'collection'.padEnd(28)} ${'INSERT'.padStart(6)} ${'MATCH'.padStart(6)} ${'UPDATE'.padStart(6)} ${'CONFLICT'.padStart(9)} ${'DEFER'.padStart(6)} ${'total'.padStart(6)}`);
  for (const name of Object.keys(plan.byCollection).sort()) {
    const c = plan.byCollection[name];
    if (options.onlyProblems && c.CONFLICT === 0 && c.DEFER === 0 && c.UPDATE === 0) continue;
    lines.push(`${name.padEnd(28)} ${String(c.INSERT).padStart(6)} ${String(c.MATCH).padStart(6)} `
      + `${String(c.UPDATE).padStart(6)} ${String(c.CONFLICT).padStart(9)} ${String(c.DEFER).padStart(6)} ${String(c._total).padStart(6)}`);
  }

  if (options.includeRecords) {
    lines.push('');
    for (const r of plan.records) {
      if (options.onlyProblems && r.outcome === OUTCOME.MATCH) continue;
      const changed = r.changedFields && r.changedFields.length ? ` changed=[${r.changedFields.join(',')}]` : '';
      lines.push(`${String(r.outcome).padEnd(8)} ${r.collection}.${scrub(r.key)}${changed}  -- ${scrub(r.reason)}`);
    }
  }
  return lines;
}
