// ============================================================================
// Bridge keys, crosswalks and per-collection ID policy.
//
// DATA ONLY -- nothing here connects to a database, and nothing here approves a
// decision. Values marked PROPOSED must not be executed until the referenced
// decision is APPROVED in decisions.mjs.
//
// Rule: a bridge key that is not PROVEN unique must never be used as the sole
// upsert key. The authoritative list of non-unique keys is `nonUniqueBridges()`,
// which is DERIVED from COLLECTION_POLICY -- there is no second hard-coded list.
// ============================================================================

/**
 * Organizational-unit crosswalk. CODE-BASED ONLY -- unitName is not unique.
 *
 * Rebuilt 2026-10-21 from LIVE source reads (15 rows) against the live target
 * (10 units). The previous version mapped all four duplicate-name pairs onto a
 * single target unit; the operator ruled that those pairs must NOT be silently
 * declared equivalent, so the four empty source codes are now DEFERRED (null).
 *
 * `null` means "no approved target mapping" -- it is NEVER a licence to create
 * or merge a unit. See UNIT_CROSSWALK_STATUS for why each null is null.
 *
 * The crosswalk itself is UNCHANGED by the 2026-10-22 schema analysis; only
 * the provenance comments were corrected. The evidence CONFIRMS the ruling: the
 * four deferred codes are the 004-era names of units the source later RENAMED
 * (ADM->DA, FIN->DF, NS->DNS, SA->DSA), the target holds the original 003-era
 * codes, and every source row's `unit_name` matches exactly one target unit's
 * `unit_name`. The join stays by CODE; `unit_name` is corroboration only.
 */
export const UNIT_CROSSWALK_PROPOSED = {
  // --- deferred: the 004-era codes the source later renamed (operator ruling
  //     2026-10-21, confirmed by the 2026-10-22 schema analysis) ---
  // Each carries 0 courses, 0 majors and 0 staff. Deferring strands zero
  // records and merges nothing.
  ADM: null, // 004-era code of "Department of Administration"; the source renamed it to DA
  FIN: null, // 004-era code of "Department of Finance"; the source renamed it to DF
  NS: null, // 004-era code of "Department of Natural Science"; the source renamed it to DNS
  SA: null, // shares "Department of Student Affairs" with DSA

  // --- deterministic: the data-bearing code of each duplicate-name pair ---
  DA: 'ADMIN', // "Department of Administration"; 3 staff
  DF: 'FINANCE', // "Department of Finance"; 3 staff
  DSA: 'STUDENT_AFFAIRS', // "Department of Student Affairs"; 3 staff
  DNS: 'DNS', // "Department of Natural Science"; 2 courses, 2 staff

  // --- deterministic: exact or unique-name matches ---
  NL: 'DNL', // "Department of Natural Language" -- unique exact name match
  FC: 'FC',
  FCS: 'FCS',
  FCST: 'FCST',
  FIS: 'FIS',
  ITSM: 'ITSM',

  // --- unresolved (operator ruling 2026-10-21): keep DL separate from DNL/NL ---
  // "Department of Language": 7 courses, 4 staff, no target equivalent.
  DL: null,
};

/**
 * Why each crosswalk entry is null. Machine-readable so the CLI can render a
 * deferred unit differently from a proposed NEW unit -- the previous rendering
 * collapsed both onto "new unit - needs approval", which was misleading.
 * Distinct from UNIT_CROSSWALK_PROPOSED by design; `null` in the crosswalk is
 * the single source of "no mapping", this map only explains it.
 *
 * PROVENANCE (2026-10-22, from the original Spring Boot project and the live
 * source; see SPRING-BOOT-SCHEMA-ANALYSIS.md §4.3). The TARGET holds the
 * original, pre-rename codes. The SOURCE holds both the original codes and the
 * post-rename codes, because the source RENAMED its units and left the old
 * code rows behind, empty. Every source row's `unit_name` matches exactly one
 * target unit's `unit_name`:
 *
 *     DA  "Department of Administration"   -> ADMIN          (3 staff)
 *     DF  "Department of Finance"          -> FINANCE        (3 staff)
 *     DSA "Department of Student Affairs"  -> STUDENT_AFFAIRS(3 staff)
 *     DNS "Department of Natural Science"  -> DNS            (2 staff, 2 courses)
 *     NL  "Department of Natural Language" -> DNL            (empty)
 *     DL  "Department of Language"        -> (no equivalent) (4 staff, 7 courses)
 *
 * So the four deferred codes are the 004-era names of units the source later
 * renamed to DA/DF/DNS/DSA. They are leftovers, not second departments, and
 * they carry 0 courses / 0 majors / 0 staff -- deferring them strands nothing
 * and merges nothing.
 */
export const UNIT_CROSSWALK_STATUS = {
  ADM: {
    state: 'DEFERRED_EMPTY_STUB',
    note: '0 courses / 0 majors / 0 staff; the 004-era code of the unit the source later renamed to DA '
      + '(both are "Department of Administration", which the target holds as ADMIN)',
  },
  FIN: {
    state: 'DEFERRED_EMPTY_STUB',
    note: '0 courses / 0 majors / 0 staff; the 004-era code of the unit the source later renamed to DF '
      + '(both are "Department of Finance", which the target holds as FINANCE)',
  },
  NS: {
    state: 'DEFERRED_EMPTY_STUB',
    note: '0 courses / 0 majors / 0 staff; the 004-era code of the unit the source later renamed to DNS '
      + '(both are "Department of Natural Science", which the target holds as DNS)',
  },
  SA: {
    state: 'DEFERRED_EMPTY_STUB',
    note: '0 courses / 0 majors / 0 staff; the 004-era code of the unit the source later renamed to DSA '
      + '(both are "Department of Student Affairs", which the target holds as STUDENT_AFFAIRS)',
  },
  DL: {
    state: 'UNRESOLVED_NO_TARGET',
    note: '7 courses, 4 staff; "Department of Language" is a DIFFERENT department from DNL '
      + '"Department of Natural Language", so it is not a naming variant and must not be merged into it',
  },
};

/** Existing Mongo units -- must all be retained under the described option. */
export const EXISTING_MONGO_UNITS = ['FC', 'FCS', 'FCST', 'FIS', 'ITSM', 'ADMIN', 'FINANCE', 'DNS', 'DNL', 'STUDENT_AFFAIRS'];

/**
 * Per-collection policy contract (actual shape used by the CLI and by
 * `nonUniqueBridges()`):
 * @type {Array<{
 *   collection:string,
 *   sourcePk:string,
 *   bridge:Array<{key:string,unique:'yes'|'no'|'unproven'|string}>,
 *   idPolicy:string,
 *   neonId:string,
 *   references:string[],
 *   duplicateDetection:string,
 *   rollback:string,
 *   decision?:string,
 *   notes?:string
 * }>}
 * Uniqueness values are compared against the exact string 'yes'; anything else
 * (including 'no' and 'unproven') counts as not-proven-unique.
 */
export const COLLECTION_POLICY = [
  {
    collection: 'roles',
    sourcePk: 'role_name',
    bridge: [{ key: 'roleName', unique: 'yes' }],
    idPolicy: 'preserve existing _id (role codes are the identity)',
    neonId: 'not applicable',
    references: ['users.role'],
    duplicateDetection: 'by roleName',
    rollback: 'insert-only rows are deletable by manifest; no updates',
  },
  {
    collection: 'users',
    sourcePk: 'user_id',
    bridge: [{ key: 'email (normalized lower-case)', unique: 'yes' }],
    idPolicy: 'PRESERVE every existing Mongo _id',
    neonId: 'additive, only if D7 approves lineage',
    references: ['staff.userId', 'students.userId'],
    duplicateDetection: 'unique index users.email; count reconciliation 312 source vs 271 target',
    rollback: 'updates restored from pre-images; never delete matched users',
    decision: 'D7.1..D7.6',
  },
  {
    collection: 'staff',
    sourcePk: 'staff_id',
    bridge: [{ key: 'staffNo', unique: 'yes' }],
    idPolicy: 'PRESERVE existing _id',
    neonId: 'additive',
    references: ['users.userId'],
    duplicateDetection: 'unique index staff.staffNo',
    rollback: 'pre-image restore for updates; delete inserts only',
  },
  {
    collection: 'students',
    sourcePk: 'student_id',
    bridge: [{ key: 'rollNo', unique: 'yes' }],
    idPolicy: 'PRESERVE existing _id',
    neonId: 'additive',
    references: ['users.userId', 'students.termId'],
    duplicateDetection: 'unique index students.rollNo; 254 source vs 241 target',
    rollback: 'pre-image restore; delete inserts only',
    notes: '15 source-only rows: 14 have Neon-only users, 1 belongs to a user already present. Never create a duplicate user for that row.',
  },
  {
    collection: 'organizationalUnits',
    sourcePk: 'unit_id',
    bridge: [{ key: 'unitCode', unique: 'yes' }, { key: 'unitName', unique: 'no' }],
    idPolicy: 'PRESERVE all 10 existing _id values; new DL gets a new _id if approved',
    neonId: 'N:1 collapse needs a crosswalk list (unitIds[]) or a run-manifest crosswalk -- one neonId cannot hold two source UUIDs',
    references: ['courses.organizationalUnitId', 'staff.positionId', 'majors', 'students'],
    duplicateDetection: 'by unitCode only; names collide by design',
    rollback: 'existing 10 units untouched (pre-image equality); delete only a newly created DL',
    decision: 'D2',
  },
  {
    collection: 'positions',
    sourcePk: 'position_id',
    bridge: [{ key: 'positionName', unique: 'unproven' }],
    idPolicy: 'PRESERVE existing _id',
    neonId: 'additive',
    references: ['staffPositionAssignments.positionId'],
    duplicateDetection: 'verify uniqueness before use as a key',
    rollback: 'delete inserts only',
  },
  {
    collection: 'staffPositionAssignments',
    sourcePk: 'assignment_id',
    bridge: [
      { key: 'staffId + positionId + startDate', unique: 'yes (source)' },
      { key: 'staffId', unique: 'no' },
    ],
    idPolicy: 'PRESERVE existing _id',
    neonId: 'additive',
    references: ['staff._id', 'positions._id'],
    duplicateDetection: 'source UNIQUE (staff_id, position_id, start_date) -- the prior SPA duplicate concern was a false positive',
    rollback: 'delete inserts only',
  },
  {
    collection: 'courses',
    sourcePk: 'course_id',
    bridge: [{ key: 'courseCode', unique: 'yes' }],
    idPolicy: 'PRESERVE existing _id',
    neonId: 'additive',
    references: ['courseMeetingRequirements.courseId', 'teachingAssignments.courseId'],
    duplicateDetection: 'unique index courses.courseCode; 67 source vs 68 target',
    rollback: 'pre-image restore for updates; delete inserts only',
    decision: 'D1',
  },
  {
    collection: 'courseMeetingRequirements',
    sourcePk: 'cmr row id',
    bridge: [{ key: 'courseId + meetingType', unique: 'no (14 duplicate LECTURE keys in source)' }],
    idPolicy: 'STAGING must preserve every source row verbatim; production canonical IDs are cmr-<CODE>-<TYPE> and collapse duplicates -- only after approval',
    neonId: 'additive on the canonical row; the staging copy keeps the source PK',
    references: ['courses.courseId'],
    duplicateDetection: 'assert 87 source rows: 77 LECTURE + 10 LAB; 14 duplicate LECTURE keys; 5 Mongo-only LECTURE keys',
    rollback: 'staging rows removed by manifest; production rows never overwritten without pre-images',
    decision: 'D5_D10',
    notes: 'source-faithful staging is distinct from production canonicalisation; no canonical value may be invented.',
  },
  {
    collection: 'teachingAssignments',
    sourcePk: 'assignment_id',
    bridge: [{ key: 'termId + courseId + sectionId', unique: 'no unique index; all 14 seeded triples overlap source' }],
    idPolicy: 'PRESERVE existing _id by default; Neon UUID as _id is a collection-specific exception requiring approval',
    neonId: 'additive',
    references: ['teachingAssignmentGroups.members[].assignmentId'],
    duplicateDetection: 'require ZERO duplicate (termId,courseId,sectionId) triples before success',
    rollback: 'quarantined docs restored from pre-images; inserted assignments removed only if undependable',
    decision: 'D6',
    notes: 'An _id change does not resolve a business-key collision.',
  },
  {
    collection: 'teachingAssignmentGroups',
    sourcePk: 'group_id',
    bridge: [{ key: 'groupName', unique: 'unproven' }],
    idPolicy: 'PRESERVE existing _id',
    neonId: 'additive',
    references: ['members[].assignmentId -> assignment map'],
    duplicateDetection: '100% of 33 member references must resolve; all 14 groups present',
    rollback: 'delete inserts only; members removed before parent',
    decision: 'D6',
  },
  {
    collection: 'academicTerms',
    sourcePk: 'term_id',
    bridge: [{ key: 'term code', unique: 'yes' }],
    idPolicy: 'PRESERVE existing _id (term-active)',
    neonId: 'additive',
    references: ['teachingAssignments.termId', 'students.termId'],
    duplicateDetection: '1 target term',
    rollback: 'no destructive change expected',
    decision: 'D1',
    notes: 'source academic_year "2025-2026" (string) vs target academicYear 2026 (number).',
  },
  {
    collection: 'examTypes',
    sourcePk: 'exam_type id',
    bridge: [{ key: 'name', unique: 'unproven' }],
    idPolicy: 'PRESERVE existing _id',
    neonId: 'additive',
    references: ['examResults', 'courseMeetingRequirements'],
    duplicateDetection: '2 source types vs 4 target types',
    rollback: 'no destructive change expected',
    decision: 'D4',
  },
  {
    collection: 'sections',
    sourcePk: 'section id',
    bridge: [{ key: 'sectionCode', unique: 'yes' }],
    idPolicy: 'PRESERVE existing _id; section-CT is absent and requires D8',
    neonId: 'additive',
    references: ['teachingAssignments.sectionId'],
    duplicateDetection: '3 target sections (A,B,C) -- CT missing',
    rollback: 'delete a newly created CT only',
    decision: 'D8',
  },
  {
    collection: 'generationSessions',
    sourcePk: 'generation id',
    bridge: [{ key: 'unproven', unique: 'unproven' }],
    idPolicy: 'deferred',
    neonId: 'deferred',
    references: ['classSchedules.generationId'],
    duplicateDetection: 'deferred',
    rollback: 'deferred',
    decision: 'D9',
  },
  {
    collection: 'classSchedules',
    sourcePk: 'schedule id',
    bridge: [{ key: 'unproven', unique: 'unproven' }],
    idPolicy: 'deferred',
    neonId: 'deferred',
    references: ['classSessions.scheduleId'],
    duplicateDetection: 'deferred',
    rollback: 'deferred',
    decision: 'D9',
  },
  {
    collection: 'classSessions',
    sourcePk: 'session id',
    bridge: [{ key: 'scheduleId + sessionDate', unique: 'yes (target index)' }],
    idPolicy: 'deferred',
    neonId: 'deferred',
    references: ['attendance.sessionId'],
    duplicateDetection: 'deferred',
    rollback: 'deferred',
    decision: 'D9',
  },
  {
    collection: 'attendance',
    sourcePk: 'attendance id',
    bridge: [{ key: 'sessionId + studentId', unique: 'yes (target index)' }],
    idPolicy: 'deferred',
    neonId: 'deferred',
    references: [],
    duplicateDetection: 'deferred',
    rollback: 'deferred',
    decision: 'D9',
  },
  {
    collection: 'timetableLobbies',
    sourcePk: 'lobby id',
    bridge: [{ key: 'unproven', unique: 'unproven' }],
    idPolicy: 'deferred; target collection is absent',
    neonId: 'deferred',
    references: [],
    duplicateDetection: 'deferred',
    rollback: 'deferred',
    decision: 'D9',
  },
];

/**
 * THE authoritative list of bridge keys that must never be used alone.
 * Derived from COLLECTION_POLICY -- there is no second hard-coded list to drift.
 */
export function nonUniqueBridges() {
  const out = [];
  for (const p of COLLECTION_POLICY) {
    for (const b of p.bridge) {
      if (b.unique !== 'yes') out.push({ collection: p.collection, key: b.key, uniqueness: b.unique });
    }
  }
  return out;
}

/**
 * Baseline counts observed by the read-only audits (2026-10-19).
 *
 * These are EXPECTATIONS pending a fresh verified reconciliation. They are never
 * enforced by this framework and MUST NOT be adjusted to force source/target
 * parity. A value may be:
 *   - a number : an observed count
 *   - null     : not counted / not applicable on that side
 * `BASELINE_LABELS` gives the explicit status of every item so no ambiguous '-'
 * survives into reporting.
 */
export const BASELINE_SOURCE_COUNTS = {
  users: 312,
  students: 254,
  staff: 43,
  organizationalUnits: 15,
  courses: 67,
  courseMeetingRequirements: 87,
  teachingAssignments: 212,
  teachingAssignmentGroups: 14,
  groupMembers: 33,
  generationSessions: 39,
  classSchedules: 1380,
  timetableLobbies: 18,
  lobbyMembers: 126,
  classSessions: 10,
  attendance: 149,
  examTypes: 2,
};

export const BASELINE_TARGET_COUNTS = {
  users: 271,
  students: 241,
  staff: 30,
  organizationalUnits: 10,
  courses: 68,
  courseMeetingRequirements: 68,
  teachingAssignments: 14,
  teachingAssignmentGroups: 0,
  classSchedules: 0,
  classSessions: 0,
  attendance: 0,
  examTypes: 4,
  sections: 3,
};

/**
 * Explicit label for each baseline item, so absent / not-applicable / not-counted
 * values are never rendered as an ambiguous '-'.
 */
export const BASELINE_LABELS = {
  users: 'observed both sides',
  students: 'observed both sides',
  staff: 'observed both sides',
  organizationalUnits: 'observed both sides',
  courses: 'observed both sides',
  courseMeetingRequirements: 'observed both sides',
  teachingAssignments: 'observed both sides',
  teachingAssignmentGroups: 'observed both sides',
  groupMembers: 'target embeds these in teachingAssignmentGroups.members (not a collection)',
  generationSessions: 'target collection present with zero documents',
  classSchedules: 'target collection present with zero documents',
  timetableLobbies: 'target collection ABSENT',
  lobbyMembers: 'target collection ABSENT (embedded)',
  classSessions: 'target collection present with zero documents',
  attendance: 'target collection present with zero documents',
  examTypes: 'observed both sides',
  sections: 'source value not captured in the audit baseline (NOT NULL, NOT ZERO)',
};

/** Backwards-compatible view. Prefer the split constants + BASELINE_LABELS. */
export const BASELINE_COUNTS = {
  source: BASELINE_SOURCE_COUNTS,
  target: BASELINE_TARGET_COUNTS,
};

/** Union of baseline keys, in a stable order, with explicit labels. */
export function baselineRows() {
  const keys = [...new Set([...Object.keys(BASELINE_SOURCE_COUNTS), ...Object.keys(BASELINE_TARGET_COUNTS)])].sort();
  return keys.map((key) => ({
    key,
    source: Object.prototype.hasOwnProperty.call(BASELINE_SOURCE_COUNTS, key) ? BASELINE_SOURCE_COUNTS[key] : null,
    target: Object.prototype.hasOwnProperty.call(BASELINE_TARGET_COUNTS, key) ? BASELINE_TARGET_COUNTS[key] : null,
    label: BASELINE_LABELS[key] || 'unlabelled',
  }));
}

/**
 * EXPLICIT MIGRATION EXCEPTIONS (operator ruling 2026-10-21).
 *
 * These are live-source facts that CANNOT be resolved mechanically. They are
 * recorded here so no later pass can silently absorb them into a bulk import.
 * Registering an exception authorises NO write and NO deletion; each is a
 * standing instruction to hold unless the named owner rules otherwise.
 *
 * All counts verified read-only against uniconnect_migration_reader on
 * 2026-10-21. Keying is course CODE, not UUID -- the source uses UUIDs and the
 * target uses slugs, so a UUID join is invalid.
 * @type {Array<{id:string,kind:string,affected:string|number,disposition:string,policy:string}>}
 */
export const MIGRATION_EXCEPTIONS = [
  {
    id: 'EX-CMR-CONSTANT',
    kind: 'TARGET_VALUE_IS_CONSTANT',
    affected: 68,
    disposition: 'HOLD -- needs an owner ruling on whether the constant is deliberate',
    policy:
      'Every one of the 68 target courseMeetingRequirements docs carries 2 sessions x 2 periods. '
      + 'The source has four distinct LECTURE shapes (2x2=29, 1x2=19, 2x1=15, 4x1=14) and two LAB '
      + 'shapes. Only 29/68 target docs match a source value, and those 29 are exactly the rows that '
      + 'happen to already be 2x2. The target therefore holds NO source-derived schedule data. '
      + 'Do not treat the target values as canonical merely because they are uniform.',
  },
  {
    id: 'EX-CMR-CONFLICT-14',
    kind: 'SOURCE_INTERNAL_CONFLICT',
    affected: 14,
    disposition: 'HOLD pending an approved academic schedule rule',
    policy:
      '14 course codes carry exactly two conflicting LECTURE rows: {1 session x 2 periods} and '
      + '{2 sessions x 1 period}. uq_course_meeting_requirements does NOT exist in the live source '
      + '(only pk_), so both rows are legitimate. Neither variant may be chosen without an academic '
      + 'owner ruling. Codes: CS-3124, CS-3223, CS-4126, CST-1123, CST-1234, CST-2123, CST-2224, '
      + 'CST-3112, CST-3254, CST-4112, CT-3135, CT-3231, CT-3233, CT-4134.',
  },
  {
    id: 'EX-CMR-LAB-10',
    kind: 'SOURCE_ROWS_ABSENT_FROM_TARGET',
    affected: 10,
    disposition: 'RETAIN AS LAB -- do not silently retype to LECTURE',
    policy:
      '10 source LAB rows have no counterpart in the target, which holds zero LAB docs. All 10 '
      + 'courses exist in target courses, so the rows are schema-compatible; the blocker is '
      + 'semantic. Original LAB type is retained in the evidence unless the academic owner '
      + 'explicitly approves reclassification. Codes: CS-3212, CS-4115, CST-1212, CST-2113, '
      + 'CST-2135, CST-2212, CST-2213, CST-2235, CST-3136, CT-2236.',
  },
  {
    id: 'EX-CMR-TYPE-LABEL-4',
    kind: 'TYPE_LABEL_DISCREPANCY',
    affected: 4,
    disposition: 'INVESTIGATE individually before changing anything',
    policy:
      'CS-3212, CS-4115, CST-1212 and CST-2113 have a source LAB row (2x2) but the target records a '
      + 'LECTURE row (2x2): identical numbers, different type label. Individually verified 2026-10-21; '
      + 'course metadata (name, creditUnit) matches on all four. The target value is the '
      + 'EX-CMR-CONSTANT, so this is NOT evidence of a deliberate retyping.',
  },
  {
    id: 'EX-COURSE-CT-2234',
    kind: 'TARGET_ONLY_RECORD',
    affected: 1,
    disposition: 'PRESERVE -- never delete to reconcile a count difference',
    policy:
      'CT-2234 "Digital System Design" exists only in the target (source 67 courses, target 68; this '
      + 'is the entire delta). Major code CT is a MAJOR, not a section. Target-only records are '
      + 'preserved by standing operator policy.',
  },
  {
    id: 'EX-UNIT-EMPTY-STUBS',
    kind: 'DEFERRED_UNMAPPED_CODES',
    affected: 4,
    disposition: 'DEFER -- no canonical code selected',
    policy:
      'ADM, FIN, NS and SA share a unit_name with a data-bearing code (DA, DF, DNS, DSA) but carry '
      + '0 courses, 0 majors and 0 staff. Not deleted, not merged, not declared equivalent. '
      + 'Deferring strands zero records.',
  },
  {
    id: 'EX-UNIT-DL',
    kind: 'UNRESOLVED_NO_TARGET',
    affected: 1,
    disposition: 'HOLD -- create a distinct unit, or defer DL-linked records',
    policy:
      'DL "Department of Language" carries 7 courses and 4 staff and has no target equivalent. It is '
      + 'a distinct unit_id and a distinct name from NL "Department of Natural Language" (0/0/0), '
      + 'which maps to DNL. DL and DNL must not be merged absent new evidence.',
  },
];

/**
 * Explicitly records which parts of the migration are NOT implemented, so no
 * reader can mistake a data table for working code.
 */
export const IMPLEMENTATION_STATUS = {
  normalization: 'NOT IMPLEMENTED (no executable normaliser exists)',
  sourceToTargetRelationshipResolution: 'NOT IMPLEMENTED (no executable resolver exists)',
  writeEngine: 'INSERT-ONLY executor exists (executor.mjs) but every write gate is CLOSED; updates/replaces are unrepresentable by design',
  rollback: 'NOT IMPLEMENTED (no rollback engine exists; compensation is restore-from-backup only)',
  unitCrosswalk: 'PROPOSED ONLY (D2 remains OPEN; the four empty stubs and DL are unresolved)',
};

