// ============================================================================
// READ MODEL -- which source tables and target collections the reconciler needs,
// and how to load them.
//
// This module does NO planning and NO writing. It only performs the reads the
// reconciliation engine consumes, through the reviewed read-only handles from
// `source.mjs` and `target.mjs`. Keeping the read layer separate means the
// planner can be tested entirely offline against literals, and means there is
// exactly one place where "the migration reads these tables" is stated.
//
// ORDERING is pinned by primary key so two reads of an unchanged database yield
// rows in the same order, which is what makes a plan reproducible.
// ============================================================================

/**
 * Source tables the reconciler reads, with the PK columns used purely for a
 * stable read order. This list is the scope of the reconciliation; a table that
 * is absent is neither read nor planned.
 *
 * `time_slots` is here because the target holds 6 time-slot documents and the
 * source holds 6 rows: without it, "every source record is accounted for"
 * could not be claimed for them. It was previously in NEITHER this list nor
 * `DEFERRED_SOURCE_READS`, which was a silent scope gap.
 */
export const SOURCE_READS = Object.freeze([
  { table: 'roles', orderBy: ['role_id'] },
  { table: 'positions', orderBy: ['position_id'] },
  { table: 'majors', orderBy: ['major_id'] },
  { table: 'semesters', orderBy: ['semester_id'] },
  { table: 'sections', orderBy: ['section_id'] },
  { table: 'exam_types', orderBy: ['exam_type_id'] },
  { table: 'academic_terms', orderBy: ['term_id'] },
  { table: 'organizational_units', orderBy: ['unit_id'] },
  { table: 'users', orderBy: ['user_id'] },
  { table: 'staff', orderBy: ['staff_id'] },
  { table: 'students', orderBy: ['student_id'] },
  { table: 'courses', orderBy: ['course_id'] },
  { table: 'time_slots', orderBy: ['period_no'] },
  { table: 'staff_position_assignments', orderBy: ['position_assignment_id'] },
  { table: 'course_meeting_requirements', orderBy: ['requirement_id'] },
  { table: 'teaching_assignments', orderBy: ['assignment_id'] },
  { table: 'teaching_assignment_groups', orderBy: ['group_id'] },
  { table: 'teaching_assignment_group_members', orderBy: ['group_id', 'assignment_id'] },
  // The operational tables. These were DEFERRED under D9 with the reason
  // "no resolver, no consumer and no relationship transform exists for it".
  // That reason was true when written and is FALSE now: the Next.js
  // application implements routes for every one of them (generationSessions is
  // read by 10 route files, classSchedules by 11, attendance by 3,
  // timetableLobbies by 2). The resolvers now exist in `reconcile.mjs`
  // (`planGenerationSessions`, `planClassSchedules`, `planClassSessions`,
  // `planAttendance`, `planTimetableLobbies`), so the records are classified
  // row by row instead of being counted.
  { table: 'generation_sessions', orderBy: ['generation_id'] },
  { table: 'class_schedules', orderBy: ['schedule_id'] },
  { table: 'class_sessions', orderBy: ['session_id'] },
  { table: 'attendance', orderBy: ['attendance_id'] },
  { table: 'timetable_lobbies', orderBy: ['lobby_id'] },
  { table: 'timetable_lobby_members', orderBy: ['member_id'] },
]);

/**
 * Deferred tables (decision D9). They are COUNTED, never loaded row-by-row, so a
 * report can name them without pulling thousands of rows into memory. Their
 * individual records are generated as DEFER rows from the counts alone.
 *
 * `collection` is null for a table that has NO counterpart collection in the
 * target at all. The reason then states why the table is out of scope, so a
 * reader can tell "deliberately excluded" apart from "not looked at".
 */
export const DEFERRED_SOURCE_READS = Object.freeze([
  {
    table: 'refresh_tokens',
    pk: 'token_id',
    collection: null,
    reason: 'session credentials: the target has no refresh-token store and a live token must never be copied '
      + 'into another system; counted so the exclusion is visible, never loaded',
  },
  {
    table: 'result_batches',
    pk: 'batch_id',
    collection: null,
    reason: 'the target has no result-batch collection; the table is empty in the live source, so nothing is lost',
  },
  {
    table: 'exam_result_documents',
    pk: 'result_document_id',
    collection: null,
    reason: 'the target has no exam-result-document collection; the table is empty in the live source, so nothing is lost',
  },
]);

/**
 * Source tables that are deliberately EXCLUDED from the migration entirely, each
 * with the reason it is excluded.
 *
 * These four are distributed-sync INFRASTRUCTURE: they have no JPA entity, no
 * migration file and no target counterpart. `cluster_nodes` is the one table
 * whose CONTENT would be actively harmful to copy -- it holds `db_host`,
 * `db_name`, `rmi_host` and `rmi_port`, i.e. live infrastructure endpoints --
 * so its absence in the target is ASSERTED, not merely assumed.
 */
export const EXCLUDED_SOURCE_TABLES = Object.freeze([
  {
    table: 'cluster_nodes',
    collection: 'clusterNodes',
    reason: 'distributed-sync infrastructure with no entity and no target counterpart; it holds live db_host / '
      + 'db_name / rmi_host / rmi_port endpoints, so copying it would leak infrastructure detail. Absence in the '
      + 'target is asserted.',
  },
  {
    table: 'merkle_roots',
    collection: 'merkleRoots',
    reason: 'distributed-sync infrastructure with no entity and no target counterpart',
  },
  {
    table: 'sync_config',
    collection: 'syncConfig',
    reason: 'distributed-sync infrastructure with no entity and no target counterpart',
  },
  {
    table: 'sync_events',
    collection: 'syncEvents',
    reason: 'distributed-sync infrastructure with no entity and no target counterpart',
  },
]);

/**
 * Every live source table, with the disposition the reconciler applies to it.
 *
 * The point of this table is that a reader can PROVE the reconciliation is
 * complete: each of the live Neon tables appears exactly once, with an explicit
 * reason for how it is handled. `assertCompleteSourceCoverage()` fails closed
 * when a table is missing from all three lists.
 *
 * @returns {Array<{table:string, disposition:'READ'|'DEFERRED'|'EXCLUDED', collection:string|null, reason:string}>}
 */
export function sourceTableInventory() {
  const out = [];
  for (const { table } of SOURCE_READS) {
    out.push({ table, disposition: 'READ', collection: null, reason: 'read and classified row by row' });
  }
  for (const d of DEFERRED_SOURCE_READS) {
    out.push({
      table: d.table,
      disposition: 'DEFERRED',
      collection: d.collection,
      reason: d.reason
        || 'deferred by decision D9: no resolver, no consumer and no relationship transform exists for it',
    });
  }
  for (const e of EXCLUDED_SOURCE_TABLES) {
    out.push({ table: e.table, disposition: 'EXCLUDED', collection: e.collection, reason: e.reason });
  }
  return out;
}

/**
 * Fail closed when a live source table is not classified by any of the three
 * lists. A table that is silently unclassified is a table the reconciliation
 * cannot account for.
 *
 * @param {string[]} liveTables the table names actually present in the source
 * @returns {{ok:boolean, missing:string[], extra:string[]}}
 */
export function assertCompleteSourceCoverage(liveTables) {
  const inventory = sourceTableInventory();
  const classified = new Set(inventory.map((i) => i.table));
  const live = new Set(liveTables || []);
  const missing = [...live].filter((t) => !classified.has(t)).sort();
  const extra = [...classified].filter((t) => !live.has(t)).sort();
  return { ok: missing.length === 0, missing, extra };
}

/**
 * Assert that no EXCLUDED source table has a counterpart in the target.
 *
 * The read-only target handle has no write method, so this can only ever
 * REPORT, never repair. It exists so that a target which somehow acquired a
 * `clusterNodes` collection is caught before any future write phase.
 *
 * @param {string[]} targetCollectionNames
 * @returns {{ok:boolean, violations:Array<{table:string, collection:string, reason:string}>}}
 */
export function assertExcludedTablesAbsent(targetCollectionNames) {
  const present = new Set(targetCollectionNames || []);
  const violations = EXCLUDED_SOURCE_TABLES
    .filter((e) => present.has(e.collection))
    .map((e) => ({ table: e.table, collection: e.collection, reason: e.reason }));
  return { ok: violations.length === 0, violations };
}

/** Target collections the reconciler reads, in the order the planner consumes them. */
export const TARGET_READS = Object.freeze([
  'roles', 'positions', 'semesters', 'sections', 'majors', 'examTypes',
  'academicTerms', 'organizationalUnits', 'users', 'staff', 'students',
  'courses', 'timeSlots', 'staffPositionAssignments', 'courseMeetingRequirements',
  'teachingAssignments', 'teachingAssignmentGroups',
  'generationSessions', 'classSchedules', 'classSessions', 'attendance', 'timetableLobbies',
]);

/**
 * List the base tables present in the source schema, so the inventory can be
 * checked against reality rather than against a hard-coded list.
 *
 * READ-ONLY: a catalog query only.
 *
 * @param {{select:Function}} source
 * @returns {Promise<string[]>}
 */
export async function listSourceTables(source) {
  const { rows } = await source.select(
    "SELECT table_name FROM information_schema.tables "
    + "WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name",
  );
  return rows.map((r) => String(r.table_name));
}

/**
 * Load every source table the planner needs. Returns a row map keyed by table
 * name. READ-ONLY: the injected handle only exposes `select()`.
 *
 * @param {{select:Function}} source
 * @returns {Promise<Record<string, object[]>>}
 */
export async function loadSourceRows(source) {
  const { readAllRows } = await import('./source.mjs');
  const out = {};
  for (const { table, orderBy } of SOURCE_READS) {
    out[table] = await readAllRows(source, table, { orderBy });
  }
  return out;
}

/**
 * Count the deferred tables so they can be reported as DEFER without loading
 * their rows. Returns `{ table: count }`.
 */
export async function countDeferred(source) {
  const { countRows } = await import('./source.mjs');
  const out = {};
  for (const { table } of DEFERRED_SOURCE_READS) {
    out[table] = await countRows(source, table);
  }
  return out;
}

/**
 * Load every target collection the planner needs. READ-ONLY: the injected handle
 * exposes no write method.
 *
 * @param {{readAll:Function}} target
 * @returns {Promise<Record<string, object[]>>}
 */
export async function loadTargetDocs(target) {
  const out = {};
  for (const name of TARGET_READS) {
    out[name] = await target.readAll(name);
  }
  return out;
}
