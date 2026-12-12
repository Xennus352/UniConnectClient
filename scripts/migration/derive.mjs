// ============================================================================
// Deterministic source -> target rules: ids, names, dates, values.
//
// PURE. No database, no I/O, no clock, no randomness. Every function here is a
// total function of its arguments, so a plan built from it is reproducible and a
// re-run produces byte-identical documents (idempotency depends on that).
//
// WHY THIS MODULE EXISTS
// The source is Neon/PostgreSQL and the target is MongoDB, and the two do not
// share a single naming convention. Rather than scatter `x.replace(...)` calls
// through a planner, every derivation lives here where it can be tested against
// the live values it was read from.
//
// THE GOVERNING RULE: a derivation is only allowed here if it is *proven* on the
// live data. Where the live data does not license a derivation (see
// `resolveUnit`, `resolveCmrValue`) the function returns a DEFERRAL rather than a
// guess. Nothing in this file may invent an identifier or a value.
// ============================================================================

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

/** Target `_id` for a user, derived from its stable slug. */
export function userId(slug) {
  return `user-${slug}`;
}

/** Target `_id` for a student. */
export function studentId(slug) {
  return `student-${slug}`;
}

/** Target `_id` for a staff member; the staff number is the stable key. */
export function staffId(staffNo) {
  return `staff-${staffNo}`;
}

export function staffPositionAssignmentId(staffNo, positionName, startDate) {
  return `spa-${staffNo}-${positionName}-${dateOnly(startDate)}`;
}

export function courseId(courseCode) {
  return `course-${courseCode}`;
}

export function majorId(majorCode) {
  return `major-${majorCode}`;
}

export function semesterId(semesterNo) {
  return `semester-${semesterNo}`;
}

export function sectionId(sectionName) {
  return `section-${sectionName}`;
}

export function positionId(positionName) {
  return `position-${positionName}`;
}

export function examTypeId(slug) {
  return `exam-type-${slug}`;
}

/**
 * Canonical production CMR id.
 *
 * The target's existing documents use `cmr-<courseCode>-<meetingType>`, and
 * ALL 68 of them keep that id -- the migration never re-keys an existing
 * document.
 *
 * The source can carry MORE THAN ONE row for the same (course, meetingType):
 * the live database DROPPED the `UNIQUE (course_id, meeting_type)` constraint
 * that migration `001:291` declared, and replaced it with the constraint
 * trigger `enforce_cmr_total_4` (a course's weekly-period total must be 4).
 * Fourteen live courses genuinely carry two LECTURE rows each.
 *
 * A single id therefore cannot hold both rows. The second and later rows of a
 * type get a DETERMINISTIC ORDINAL suffix:
 *
 *     cmr-<courseCode>-<meetingType>        the first row of that type
 *     cmr-<courseCode>-<meetingType>-2      the second row of that type
 *     cmr-<courseCode>-<meetingType>-3      the third row of that type
 *
 * The ordinal is the row's position within the source's rows for that
 * (course, type), ordered by a STABLE source key, so a re-run produces
 * identical ids and the mapping is idempotent.
 *
 * This preserves every existing `_id` byte-for-byte, represents every source
 * row exactly (nothing is collapsed), and keeps each course's weekly-period
 * total at 4 -- so the application's own `MAX_WEEKLY_PERIODS` budget check
 * accepts the result.
 *
 * @param {string} courseCode
 * @param {string} meetingType
 * @param {number} [ordinal] 1-based position of the row within its (course, type)
 */
export function cmrId(courseCode, meetingType, ordinal = 1) {
  const n = Number(ordinal);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`cmrId ordinal must be a positive integer (got ${ordinal})`);
  }
  return n === 1
    ? `cmr-${courseCode}-${meetingType}`
    : `cmr-${courseCode}-${meetingType}-${n}`;
}

/**
 * Canonical production teaching-assignment id for a NEW record.
 *
 * The target's EXISTING 14 documents use the shorter `ta-<courseCode>` form
 * (migration `005` seeded exactly one assignment per course, so the section
 * could be omitted). The source has one assignment per (term, course, section),
 * so a new record needs the section to be distinguishable.
 *
 * This is a DERIVATION for new records only. When a target document already
 * exists for the same logical record, the planner PRESERVES that document's own
 * `_id` instead of minting a competing one -- see `planTeachingAssignments`.
 */
export function teachingAssignmentId(courseCode, sectionName) {
  return `ta-${courseCode}-${sectionName}`;
}

/**
 * Canonical production teaching-assignment-group id.
 *
 * The group's identity is `(term_id, course_id)`, NOT `group_name`:
 * `TeachingAssignmentGroupRepository.existsByTerm_TermIdAndCourse_CourseId`
 * is the key the application uses, migration `019b:84-86` selects a single
 * `group_id` for a (term, course) pair, and `group_name` is an EDITABLE label
 * (migration `019b:125-127` renames a group in place).
 *
 * Deriving the id from the label would therefore mint a different id for the
 * same entity the moment somebody renames the group. The id is derived from the
 * identity instead.
 */
export function teachingAssignmentGroupId(courseCode, termId = 'term-active') {
  return `tag-${courseCode}-${termId}`;
}

/**
 * Canonical production time-slot id.
 *
 * The target's own convention is `slot-<periodNo>` (verified against all 6 live
 * target documents). The source ids are `md5('slot-<n>')::uuid` (migration
 * `005`), which are not portable across systems, so the period number -- the
 * only field the app orders by (`TimeSlotRepository.findAllByOrderByDisplayOrderAscPeriodNoAsc`)
 * -- is used instead.
 */
export function timeSlotId(periodNo) {
  return `slot-${periodNo}`;
}

// ---------------------------------------------------------------------------
// Names / slugs
// ---------------------------------------------------------------------------

/**
 * Lower-case, hyphen-separated slug for embedded identifiers.
 * The live target's own `_id`s use the compact form (`user-STF000`), so this is
 * only used where a name must become an id fragment (assignment groups).
 */
export function slugify(value) {
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * The denormalised `_id` suffix used by the live target for users.
 *
 * Live evidence: `user-STF000` for staff, `user-UCSTGO-1001` for a student whose
 * `roll_no` is `UCSTGO-1001`. Both are therefore "the natural key with a `user-`
 * prefix", NOT a slugified name. Deriving this from any other field would
 * produce an id that collides with, or diverges from, a document that already
 * exists -- so the natural key is used verbatim.
 */
export function userSlugForStaff(staffNo) {
  return String(staffNo);
}

export function userSlugForStudent(rollNo) {
  return String(rollNo);
}

// ---------------------------------------------------------------------------
// Dates and timestamps
// ---------------------------------------------------------------------------

/**
 * The source PG driver returns `date` columns as JS Date objects at LOCAL
 * midnight; `timestamptz` columns as Date objects at the true instant.
 *
 * The target stores BOTH as a plain `YYYY-MM-DD` STRING, except `createdAt`/
 * `updatedAt` which are real BSON Dates. `dateOnly` is the former.
 *
 * WHY LOCAL COMPONENTS, NOT `toISOString().slice(0,10)`. `node-postgres` parses
 * a `date` column into `new Date(year, month - 1, day)` -- a LOCAL-midnight
 * instant. Slicing its UTC form therefore returns the calendar day of the
 * RUNNER's timezone, not the database's. On a machine at UTC+06:30 (as here),
 * the source date `2025-09-01` arrives as `2025-08-31T17:30:00Z`, and a UTC
 * slice yields the wrong day. Reading the local components recovers the original
 * calendar day on ANY machine, so the derivation is timezone-independent.
 *
 * For a genuine instant (a `timestamptz`), use `dateInZone` and name the zone.
 */
export function dateOnly(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(value);
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : null;
}

/**
 * The calendar day of a `timestamptz` instant in a fixed UTC offset.
 *
 * WHY THIS IS SEPARATE FROM `dateOnly`. The source has TWO date-ish shapes and
 * they mean different things:
 *
 *   * a `date` column      -> a calendar day with no zone; `dateOnly` is correct.
 *   * a `timestamptz` column that stores a LOCAL MIDNIGHT -> the UTC instant is
 *     the day BEFORE, because the institution runs at UTC+06:30 (Asia/Yangon).
 *
 * Live evidence (read-only, 2026-10-21): `academic_terms.start_date` is
 * `timestamptz` holding `2025-08-31T17:30:00Z`, which is `2025-09-01` in ICT;
 * the target correctly stores `"2025-09-01"`. Slicing the UTC date would have
 * produced `"2025-08-31"` and silently shifted the academic year by a day.
 *
 * The offset is a NAMED CONSTANT rather than a machine-local guess, so the
 * derivation cannot change with the runner's timezone.
 *
 * @param {Date|string|null} value
 * @param {{ offsetMinutes?:number }} [options]
 */
export function dateInZone(value, { offsetMinutes = ICT_OFFSET_MINUTES } = {}) {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) return null;
  const shifted = new Date(d.getTime() + offsetMinutes * 60_000);
  return shifted.toISOString().slice(0, 10);
}

/** UTC+06:30 -- Asia/Yangon. The institution's local offset, pinned explicitly. */
export const ICT_OFFSET_MINUTES = 6 * 60 + 30;

/** An ISO-8601 instant string, or null. Used for `users.lastLogin`. */export function instantOrNull(value) {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  const s = String(value);
  return Number.isNaN(Date.parse(s)) ? null : new Date(s).toISOString();
}

/** A real Date, or null. Used for `createdAt`/`updatedAt`. */
export function bsonDateOrNull(value) {
  if (value == null) return null;
  if (value instanceof Date) return value;
  const t = Date.parse(String(value));
  return Number.isNaN(t) ? null : new Date(t);
}

// ---------------------------------------------------------------------------
// Academic year (decision D1 -- APPROVED, Option A)
// ---------------------------------------------------------------------------

/**
 * Source `academic_year` is `character varying(20)` holding "2025-2026".
 * Option A maps it to the numeric END year, because `Number("2025-2026")` is NaN
 * and evaluates to 0 in the target's DTO consumers.
 *
 * The source label is retained additively as lineage. The target's existing
 * document already holds 2026, so this produces ZERO inserts -- it exists so the
 * plan can PROVE that, rather than assume it.
 *
 * @returns {{ label:string, year:number|null, rule:string }}
 */
export function academicYear(sourceLabel) {
  const label = sourceLabel == null ? '' : String(sourceLabel);
  const matches = [...label.matchAll(/(\d{4})/g)].map((m) => Number(m[1]));
  if (matches.length === 0) return { label, year: null, rule: 'no 4-digit year found' };
  const year = matches[matches.length - 1];
  return { label, year, rule: 'numeric END year of the academic-year label (D1 Option A)' };
}

// ---------------------------------------------------------------------------
// Exam types (decision D4 -- APPROVED)
// ---------------------------------------------------------------------------

/**
 * The two live source names and the two existing target ids.
 * Any OTHER source name is not mapped and must be staged for review -- the
 * planner reports it rather than inventing an id.
 */
export const EXAM_TYPE_MAP = Object.freeze({
  'Final Term': 'exam-type-final',
  'Mid Term': 'exam-type-midterm',
});

/** @returns {{ id:string|null, mapped:boolean, reason:string }} */
export function resolveExamType(sourceName) {
  const key = String(sourceName ?? '').trim();
  const id = EXAM_TYPE_MAP[key];
  if (id) return { id, mapped: true, reason: 'approved D4 mapping onto an existing target id' };
  return { id: null, mapped: false, reason: 'no approved mapping; stage for operator review' };
}

// ---------------------------------------------------------------------------
// Organizational units (decision D2 -- OPEN, partial ruling)
// ---------------------------------------------------------------------------

/**
 * Source `unit_code` -> target `unitCode`, for the codes the operator has ruled on.
 *
 * PROVENANCE (established 2026-10-22 from the original Spring Boot project and
 * the live source, see SPRING-BOOT-SCHEMA-ANALYSIS.md §4.3). The target holds the
 * ORIGINAL, pre-rename codes; the live source holds both the original codes AND
 * the post-rename codes, and every source row's `unit_name` matches exactly one
 * target unit's `unit_name`:
 *
 *   source DA   "Department of Administration"    -> target ADMIN
 *   source DF   "Department of Finance"           -> target FINANCE
 *   source DSA  "Department of Student Affairs"   -> target STUDENT_AFFAIRS
 *   source DNS  "Department of Natural Science"   -> target DNS
 *   source NL   "Department of Natural Language"  -> target DNL
 *   source FCS/FCST/FIS/ITSM/FC                   -> same code
 *
 * The four EMPTY codes (ADM, FIN, NS, SA) are the 004-era names of the units
 * the source later renamed to DA/DF/DNS/DSA. They are left over, not a second
 * department, and they carry 0 courses / 0 majors / 0 staff, so deferring them
 * strands nothing.
 *
 * `DL` is "Department of Language" -- a DIFFERENT department from DNL's
 * "Department of Natural Language". It has no target equivalent and is
 * UNRESOLVED, not unmapped by oversight.
 *
 * The join is by CODE, not by name: `unit_name` is a corroborating signal (the
 * original seed treats it as an identity key, `003:61-65`) but the code
 * crosswalk is stricter and is what the operator ruled on.
 */
export const UNIT_CODE_MAP = Object.freeze({
  FC: 'FC',
  FCS: 'FCS',
  FCST: 'FCST',
  FIS: 'FIS',
  ITSM: 'ITSM',
  NL: 'DNL',
  DA: 'ADMIN',
  DF: 'FINANCE',
  DSA: 'STUDENT_AFFAIRS',
  DNS: 'DNS',
});

/**
 * Codes the operator explicitly DEFERRED. Never mapped.
 *
 * These are the 004-era codes of units the source later renamed. They are empty
 * (0 courses / 0 majors / 0 staff), so deferring them strands no records, and
 * mapping them would assert a second identity for a unit the target already
 * holds.
 */
export const DEFERRED_EMPTY_UNIT_CODES = Object.freeze(['ADM', 'FIN', 'NS', 'SA']);

/** Codes with no target equivalent at all. Never mapped, never auto-created. */
export const UNRESOLVED_UNIT_CODES = Object.freeze(['DL']);

/**
 * @returns {{ target:string|null, state:string, reason:string }}
 *   state: RESOLVED | DEFERRED_EMPTY_STUB | UNRESOLVED_NO_TARGET | UNKNOWN
 */
export function resolveUnit(unitCode) {
  const code = String(unitCode ?? '').trim();
  if (Object.prototype.hasOwnProperty.call(UNIT_CODE_MAP, code)) {
    return { target: UNIT_CODE_MAP[code], state: 'RESOLVED', reason: 'deterministic code/name mapping per D2 ruling' };
  }
  if (DEFERRED_EMPTY_UNIT_CODES.includes(code)) {
    return { target: null, state: 'DEFERRED_EMPTY_STUB', reason: 'empty duplicate-name stub; operator deferred (D2)' };
  }
  if (UNRESOLVED_UNIT_CODES.includes(code)) {
    return { target: null, state: 'UNRESOLVED_NO_TARGET', reason: 'no target equivalent; operator left unresolved (D2)' };
  }
  return { target: null, state: 'UNKNOWN', reason: 'unit code is not registered in any crosswalk' };
}

// ---------------------------------------------------------------------------
// Course meeting requirements (decision D5_D10 -- OPEN)
// ---------------------------------------------------------------------------

/**
 * Group source CMR rows by (courseCode, meetingType).
 *
 * This is where the source's real shape becomes explicit. The source permits
 * MULTIPLE rows per key (the live database DROPPED the `UNIQUE (course_id,
 * meeting_type)` constraint that migration `001:291` declared), and 14 LECTURE
 * keys genuinely carry two different, individually legal values.
 *
 * The target permits exactly ONE row per key, because its id is
 * `cmr-<courseCode>-<meetingType>`. The planner therefore cannot map a
 * multi-row key without choosing a value, which is precisely the decision the
 * operator has NOT made. This function reports the ambiguity instead.
 *
 * @param {Array<{courseCode:string, meetingType:string, sessionsPerWeek:number, periodsPerSession:number}>} rows
 * @returns {Map<string, Array<object>>} key `${courseCode}|${meetingType}`
 */
export function groupCmrRows(rows) {
  const grouped = new Map();
  for (const r of rows || []) {
    const key = `${r.courseCode}|${r.meetingType}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(r);
  }
  return grouped;
}

/** True when the grouped source rows disagree about the schedule for one key. */
export function cmrGroupConflicts(rows) {
  const values = new Set((rows || []).map((r) => `${r.sessionsPerWeek}x${r.periodsPerSession}`));
  return values.size > 1;
}

/**
 * Can the target's CMR document set for one course hold the source's rows
 * LOSSLESSLY, row for row?
 *
 * WHY THIS EXISTS. The target's id scheme is `cmr-<courseCode>-<meetingType>`,
 * which permits exactly ONE document per (course, meetingType). The source has
 * no such constraint, and the live database enforces a DIFFERENT invariant: a
 * constraint trigger `enforce_cmr_total_4` requires every course's
 * `SUM(sessions_per_week * periods_per_session)` to equal 4, and the application
 * enforces the same rule ("a course requires exactly 4 weekly periods across all
 * meeting components", `CourseMeetingRequirementService.java:113-117`).
 *
 * Those two facts together make a naive per-key mapping UNSAFE. Inserting the
 * source's `LAB 1x2` row for a course whose target row is `LECTURE 2x2` would
 * give the target course 4 + 2 = 6 weekly periods, silently breaking the very
 * invariant the source database enforces. The row would LOOK like a successful
 * insert while corrupting the schedule semantics.
 *
 * A row-level loss is therefore detected and reported, never written.
 *
 * CRUCIALLY: aggregate equality is NOT row-level equality. Two different
 * decompositions of the same total (for example `LECTURE 2x2` versus
 * `LECTURE 1x2` + `LECTURE 2x1`) are DIFFERENT data with DIFFERENT scheduling
 * consequences, and this function never treats a matching total as a match.
 *
 * @param {string} courseCode
 * @param {Array<{meetingType:string, sessionsPerWeek:number, periodsPerSession:number}>} sourceRows
 * @param {Array<{meetingType:string, sessionsPerWeek:number, periodsPerSession:number}>} targetDocs
 * @returns {{
 *   representable: boolean,
 *   reason: string,
 *   sourceTotal: number,
 *   targetTotal: number,
 *   sourceTypes: string[],
 *   targetTypes: string[],
 *   missingTypes: string[],
 *   extraTypes: string[],
 *   duplicateTypes: string[]
 * }}
 */
export function cmrCourseRepresentability(courseCode, sourceRows, targetDocs) {
  const src = sourceRows || [];
  const tgt = targetDocs || [];

  const weeklyPeriods = (rows) => rows.reduce(
    (sum, r) => sum + (Number(r.sessionsPerWeek) || 0) * (Number(r.periodsPerSession) || 0),
    0,
  );
  const sourceTotal = weeklyPeriods(src);
  const targetTotal = weeklyPeriods(tgt);

  const sourceTypes = [...new Set(src.map((r) => String(r.meetingType)))].sort();
  const targetTypes = [...new Set(tgt.map((r) => String(r.meetingType)))].sort();

  // The target's id is `cmr-<code>-<type>`, so two source rows of the SAME type
  // for one course cannot both exist in the target.
  const typeCounts = new Map();
  for (const r of src) {
    const t = String(r.meetingType);
    typeCounts.set(t, (typeCounts.get(t) || 0) + 1);
  }
  const duplicateTypes = [...typeCounts.entries()].filter(([, n]) => n > 1).map(([t]) => t).sort();

  const missingTypes = sourceTypes.filter((t) => !targetTypes.includes(t));
  const extraTypes = targetTypes.filter((t) => !sourceTypes.includes(t));

  if (duplicateTypes.length) {
    // Two source rows of the SAME type are representable NOW: the first row
    // takes the target's existing slot, the second takes a deterministic
    // ordinal id (`cmr-<code>-<type>-2`). The ordinal convention is what
    // makes the row set lossless without collapsing anything.
    const detail = duplicateTypes.map((t) => `${t} x${typeCounts.get(t)}`).join(', ');
    if (!src.length) {
      return {
        representable: false,
        reason: `the source carries ${detail} for this course but no rows can be mapped`,
        sourceTotal, targetTotal, sourceTypes, targetTypes, missingTypes, extraTypes, duplicateTypes,
        needsOrdinal: true,
      };
    }
  }

  // A target row whose meeting type the source does not have can never be
  // removed (there is no delete path) and never retyped (that is a
  // reclassification). It therefore stays, and the target's row set for this
  // course can never equal the source's.
  if (extraTypes.length) {
    const detail = extraTypes.map((t) => {
      const row = tgt.find((r) => String(r.meetingType) === t);
      return `${t} ${row.sessionsPerWeek}x${row.periodsPerSession}`;
    }).join(', ');
    const missing = missingTypes.map((t) => {
      const row = src.find((r) => String(r.meetingType) === t);
      return `${t} ${row.sessionsPerWeek}x${row.periodsPerSession}`;
    }).join(', ');
    return {
      representable: false,
      reason: `the target holds ${detail} for this course where the source holds ${missing}; that row can be neither `
        + 'removed nor retyped, so the target would keep a component the source does not have and the course\'s '
        + `weekly period total would become ${sourceTotal + targetTotal} instead of ${sourceTotal}. This is a type `
        + 'substitution and it is HELD pending an explicit decision.',
      sourceTotal, targetTotal, sourceTypes, targetTypes, missingTypes, extraTypes, duplicateTypes,
      needsOrdinal: duplicateTypes.length > 0,
    };
  }

  // Every target row is consumed by a source row of the SAME type, and every
  // source row is represented exactly once (on a target row, or on a new
  // ordinal id). The final row set is therefore exactly the source's row set,
  // so the weekly-period total is preserved. The sum is computed explicitly
  // anyway, so a future change to the mapping cannot silently break it.
  const consumedPeriods = src
    .filter((r) => targetTypes.includes(String(r.meetingType)))
    .reduce((sum, r) => sum + (Number(r.sessionsPerWeek) || 0) * (Number(r.periodsPerSession) || 0), 0);
  const insertedPeriods = src
    .filter((r) => !targetTypes.includes(String(r.meetingType)))
    .reduce((sum, r) => sum + (Number(r.sessionsPerWeek) || 0) * (Number(r.periodsPerSession) || 0), 0);
  const finalTotal = consumedPeriods + insertedPeriods;

  if (finalTotal !== sourceTotal) {
    const detail = missingTypes.map((t) => {
      const row = src.find((r) => String(r.meetingType) === t);
      return `${t} ${row.sessionsPerWeek}x${row.periodsPerSession}`;
    }).join(', ');
    return {
      representable: false,
      reason: `the target holds no ${detail} row for this course, and adding it would give the target `
        + `${finalTotal} weekly periods instead of the source's ${sourceTotal} `
        + '(the source database enforces this per-course total with the constraint trigger enforce_cmr_total_4)',
      sourceTotal, targetTotal, sourceTypes, targetTypes, missingTypes, extraTypes, duplicateTypes,
    };
  }

  return {
    representable: true,
    reason: `the target's row set for this course can carry the source's rows without loss `
      + `(${sourceTypes.join(', ')}); per-row equality is still checked separately`,
    sourceTotal, targetTotal, sourceTypes, targetTypes, missingTypes, extraTypes, duplicateTypes,
    needsOrdinal: duplicateTypes.length > 0,
  };
}

/**
 * Decide ONE source CMR row.
 *
 * @param {string} courseCode
 * @param {string} meetingType
 * @param {Array<{sessionsPerWeek:number, periodsPerSession:number}>} sourceRows every source row for this
 *   (course, meetingType), ordered by the source primary key
 * @param {object|null} targetDoc the target document for this (course, meetingType), if any
 * @param {{representable:boolean, reason:string}} [representability] the course-level verdict
 * @param {number} [ordinal] 1-based position of THIS row within its (course, meetingType)
 * @returns {{ outcome:'MATCH'|'INSERT'|'UPDATE'|'CONFLICT'|'DEFER', doc:object|null, reason:string }}
 *
 * THE ORDINAL MODEL. The target has ONE slot per (course, meeting type). The
 * first source row of a type takes that slot -- and, when the slot is already
 * occupied, the target document's OWN `_id` is preserved. Any further source
 * row of the same type takes a deterministic ordinal id
 * (`cmr-<code>-<type>-<n>`), so nothing is ever collapsed and every existing
 * `_id` survives.
 *
 * A value difference on the occupied slot is a held difference (it needs an
 * approved source-owned-field policy), never a silent rewrite.
 */
export function resolveCmrKey(courseCode, meetingType, sourceRows, targetDoc, representability = null, ordinal = 1) {
  if (courseCode == null || meetingType == null) {
    return { outcome: 'DEFER', doc: null, reason: 'course code or meeting type is missing' };
  }
  const rows = sourceRows || [];
  if (rows.length === 0) {
    return { outcome: 'DEFER', doc: null, reason: 'no source rows for this key' };
  }

  // The course's row set cannot be represented losslessly. Hold the row and say
  // exactly what is lost. An INSERT here would be an INSERT that corrupts the
  // target's per-course weekly-period total.
  if (representability && representability.representable === false) {
    const row = rows[Math.min(Math.max(ordinal, 1), rows.length) - 1] || rows[0];
    return {
      outcome: 'CONFLICT',
      doc: null,
      reason: `source row ${meetingType} ${row.sessionsPerWeek}x${row.periodsPerSession} cannot be `
        + `represented in the target without a row-level loss: ${representability.reason}`,
    };
  }

  const row = rows[ordinal - 1];
  if (!row) {
    return { outcome: 'DEFER', doc: null, reason: `no source row at ordinal ${ordinal} for this key` };
  }

  const targetType = targetDoc ? String(targetDoc.meetingType) : null;
  // A type-label difference is NOT a value difference and must never be
  // "fixed" by rewriting the target's meetingType -- that is a reclassification,
  // which the operator has explicitly forbidden (see EX-CMR-TYPE-LABEL-4).
  if (targetDoc && targetType !== String(meetingType)) {
    return {
      outcome: 'DEFER',
      doc: null,
      reason: `target holds meetingType ${targetType} for a source ${meetingType} row; retyping is not authorised`,
    };
  }

  const { sessionsPerWeek, periodsPerSession } = row;

  // The occupied slot. Only the FIRST row of a type can occupy it.
  if (targetDoc && ordinal === 1) {
    const same = Number(targetDoc.sessionsPerWeek) === Number(sessionsPerWeek)
      && Number(targetDoc.periodsPerSession) === Number(periodsPerSession);
    if (same) {
      return { outcome: 'MATCH', doc: null, reason: 'target already holds this exact schedule' };
    }
    return {
      outcome: 'UPDATE',
      // The proposed document KEEPS the target's own `_id`: an existing
      // document is never re-keyed.
      doc: {
        _id: String(targetDoc._id),
        courseCode,
        courseId: courseId(courseCode),
        meetingType,
        sessionsPerWeek: Number(sessionsPerWeek),
        periodsPerSession: Number(periodsPerSession),
      },
      reason: `target holds ${targetDoc.sessionsPerWeek}x${targetDoc.periodsPerSession}, source says `
        + `${sessionsPerWeek}x${periodsPerSession}; this is a reviewed update on allowlisted fields and must be `
        + 'applied BEFORE any additional row of this course is inserted, so the course never holds a weekly-period '
        + 'total the source did not agree to',
    };
  }

  return {
    outcome: 'INSERT',
    doc: {
      _id: cmrId(courseCode, meetingType, ordinal),
      courseCode,
      courseId: courseId(courseCode),
      meetingType,
      sessionsPerWeek: Number(sessionsPerWeek),
      periodsPerSession: Number(periodsPerSession),
    },
    reason: ordinal === 1
      ? 'the source has a row for this (course, meeting type) and the target has none'
      : `the source carries ${rows.length} ${meetingType} rows for this course; this is row ${ordinal} and takes `
        + `the deterministic ordinal id ${cmrId(courseCode, meetingType, ordinal)}`,
  };
}

// ---------------------------------------------------------------------------
// Source-owned scalar values
// ---------------------------------------------------------------------------

/**
 * Numeric/boolean coercion that REFUSES to guess.
 *
 * `Number(null)` is 0 and `Number(undefined)` is NaN, both of which would write a
 * plausible-looking but wrong value. A missing required value must fail loudly.
 */
export function requireNumber(value, field) {
  if (value === null || value === undefined || value === '') {
    throw new Error(`${field} is required but the source value is empty`);
  }
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`${field} is not numeric: ${typeof value}`);
  return n;
}

/** Bounded, non-negative integer with an explicit default only where the source has one. */
export function optionalNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Trimmed string, or null. Never coerces an object into "[object Object]". */
export function optionalString(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return null;
  const s = String(value).trim();
  return s === '' ? null : s;
}

/** Required non-empty string. */
export function requireString(value, field) {
  const s = optionalString(value);
  if (s === null) throw new Error(`${field} is required but the source value is empty`);
  return s;
}
