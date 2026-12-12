// ============================================================================
// Administrator decision register -- NeON -> MongoDB migration.
//
// Mirrors the 2026-10-19 Administrator Decision Register. THE CODE NEVER
// APPROVES ANYTHING ON ITS OWN: a decision ships OPEN unless an explicit
// operator approval is recorded in DECISION_APPROVALS below. A phase whose
// dependencies are not APPROVED is BLOCKED by construction and cannot be
// forced with a CLI flag.
//
// To approve a decision an operator edits DECISION_APPROVALS (approvedBy,
// approvedAt, evidence) so it matches the signed register. That edit is the
// audit trail; an entry missing any of those fields is rejected at import time
// and again by validateRegister().
//
// SINGLE SOURCE OF TRUTH (this file):
//   * `PHASE_PREREQUISITES` is the ONLY place phase -> decision wiring lives.
//   * `DECISION_DEFS` holds the descriptive text; it does NOT repeat wiring.
//   * `DECISIONS[id].blocks` is DERIVED from PHASE_PREREQUISITES.
//   * `phaseGate`/`phaseState` derive from the same data (no duplicated lists).
// There is NO approval override flag, and no runtime enforcement claim: this is
// design validation only, because no migration executor exists in the framework.
// ============================================================================

export const OPEN = 'OPEN';
export const APPROVED = 'APPROVED';

export const PHASE_IDS = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'];

/**
 * The immutable phase -> prerequisite mapping. This is the authoritative wiring.
 * P2 explicitly depends on D1 and P4 explicitly depends on D2; `validateRegister`
 * fails if either is removed.
 */
export const PHASE_PREREQUISITES = {
  P0: [],
  P1: ['D1', 'D2', 'D4', 'D8'],
  P2: ['D1', 'D7.1', 'D7.2', 'D7.3', 'D7.4', 'D7.5', 'D7.6'],
  P3: ['D1', 'D2', 'D5_D10'],
  P4: ['D2', 'D6', 'D8'],
  P5: ['D9'],
  P6: [],
  P7: [],
};

/** Decisions that are registered but gate no phase. */
export const NON_PHASE_DECISIONS = ['SESSIONS_ROUTE'];

/**
 * Descriptive decision text only. `status` and `blocks` are applied below, so a
 * phase list can never be duplicated (and therefore can never drift) here.
 * @type {Record<string, {title:string,options?:string[],note?:string}>}
 */
export const DECISION_DEFS = {
  D1: {
    title: 'Academic-year semantics',
    options: [
      'A: store the numeric end-year (2026) additively and keep the source label "2025-2026" as lineage only',
      'B: store the source string and change the numeric consumers (app/api/terms/route.ts)',
    ],
    note: 'Number("2025-2026") evaluates to 0 in the current DTO code.',
  },
  D2: {
    title: 'Organizational-unit crosswalk and whether to create DL',
    options: [
      'retain all 10 existing Mongo units and create exactly one new unit DL (post-P1 total 11)',
      'retain all 10 existing Mongo units and create none (DL source rows stay unmapped)',
    ],
    note: 'Matching must be code-based; unitName is not unique (ADM/DA, DF/FIN, DSA/SA, DNS/NS).',
  },
  D4: {
    title: 'Exam-type mapping',
    options: [
      'map Final Term -> exam-type-final and Mid Term -> exam-type-midterm; preserve Quiz and Tutorial',
      'leave source exam-type names as-is',
    ],
  },
  D5_D10: {
    title: 'CMR: source-faithful staging vs production canonicalisation, and academic-owner canonical values',
    note: '87 source rows (77 LECTURE + 10 LAB) include 14 duplicate LECTURE keys; Mongo uses one row per (course,type).',
  },
  D6: {
    title: 'Teaching-assignment collision strategy and target _id policy',
    options: [
      'quarantine the 14 seeded assignments (with pre-images) then import the 212 source assignments',
      'replace the seeded assignments after approval',
      'per-triple documented reconciliation',
    ],
    note: 'All 14 seeded business triples overlap source triples; there is no unique index on (termId,courseId,sectionId).',
  },
  'D7.1': { title: '14 Neon-only STAFF users WITHOUT staff profiles' },
  'D7.2': { title: '13 Neon-only STAFF users WITH staff profiles' },
  'D7.3': { title: '14 Neon-only STUDENT users' },
  'D7.4': { title: '1 Neon-only SYSTEM_ADMIN user' },
  'D7.5': { title: '1 Mongo-only STUDENT user' },
  'D7.6': { title: '2 inactive-state conflicts (Neon inactive / Mongo active, both STUDENT)' },
  D8: {
    title: 'Create section-CT',
    note: 'section-CT is required by 50 source assignments and by mid-term eligibility logic.',
  },
  D9: {
    title: 'Defer materialisation of generationSessions / classSchedules / timetableLobbies / classSessions / attendance',
  },
  SESSIONS_ROUTE: {
    title: 'Scope of the stale /api/sessions "name" field fix (separate code issue)',
    note: 'app/api/sessions/route.ts selects a `name` field that does not exist on generationSessions.',
  },
};

/** Every decision that gates a phase (derived from PHASE_PREREQUISITES). */
const phasesForDecision = (id) => PHASE_IDS.filter((phase) => (PHASE_PREREQUISITES[phase] || []).includes(id));

/**
 * OPERATOR-APPROVED DECISIONS -- THE AUDIT TRAIL.
 *
 * A decision leaves OPEN only on an explicit operator instruction that cites the
 * evidence. Editing THIS table is the audit trail: every entry MUST record
 * `approvedBy`, `approvedAt` and the `evidence` that supports it. An entry
 * without a complete audit trail is rejected at import time (and again by
 * `validateRegister`). Nothing here can approve a decision that is not already
 * present in DECISION_DEFS.
 *
 * Approved on 2026-10-20 under the operator's conservative-migration work order:
 *   * D7.5 -- preserve the Mongo-only STUDENT (never delete a target-only record)
 *   * D7.6 -- leave the 2 inactive-state conflicts unchanged; stage as conflicts
 *   * D9   -- defer sessions/schedules/lobbies/attendance (no resolver exists)
 * Approved on 2026-10-20 (pass 3) after independent review against authoritative
 * repo evidence (database/migrations/*.sql) plus the verified live target:
 *   * D4   -- map the two seeded source exam-type names onto the existing target
 *             ids; insert-only; never rename or overwrite anything
 * Each approval authorises NO write and NO deletion by itself.
 *
 * Approved on 2026-10-21 after live read-only source access was granted:
 *   * D1   -- Option A (numeric end-year 2026, source label as lineage only);
 *             ZERO academicTerms inserts, the target document is already correct
 *
 * Every other decision stays OPEN because evidence/policy does not fully
 * determine it (D2 create-DL + the four duplicate-name unit codes, D5_D10 CMR,
 * D6 collisions, D7.1-D7.4 account inserts, D8 section-CT) or it is an
 * application-code issue (SESSIONS_ROUTE). See DECISION-DOSSIER.md passes 3-7
 * for the per-decision evidence, including three cases where repo evidence
 * actively CONTRADICTS an earlier premise (D1 academic_year type; D5_D10
 * uniqueness; the unit-code crosswalk), and one case where the live target was
 * found to hold a CONSTANT rather than source-derived data (D5_D10 schedules).
 * @type {Record<string, {approvedBy:string, approvedAt:string, evidence:string}>}
 */
export const DECISION_APPROVALS = {
  D4: {
    approvedBy: 'operator -- conservative-migration work order 2026-10-20 (pass 3)',
    approvedAt: '2026-10-20',
    evidence:
      'Authoritative source evidence: database/migrations/006_exam_types_and_batch_unique.sql '
      + "seeds exactly two exam types, 'Mid Term' (md5('exam_types:MID-TERM')::uuid) and "
      + "'Final Term' (md5('exam_types:FINAL-TERM')::uuid), and 001_initial_schema.sql:410 "
      + 'enforces UNIQUE (exam_type_name); no other migration inserts exam_types. Verified live '
      + 'target (2026-10-20, read-only): _id exam-type-final/exam-type-midterm/exam-type-quiz/'
      + 'exam-type-tutorial. ACTION SCOPE: map the two confirmed source names onto the existing '
      + 'target ids; a matched type is never rewritten; Quiz/Tutorial and every other existing '
      + 'target type is preserved untouched. No rename, no overwrite, no deletion. Any ADDITIONAL '
      + 'exam type found in the live source is STAGED FOR REVIEW, not auto-created.',
  },
  'D7.5': {
    approvedBy: 'operator -- conservative-migration work order 2026-10-20',
    approvedAt: '2026-10-20',
    evidence:
      'Operator policy "preserve target-only records; do not delete records simply because they '
      + 'are absent from Neon". The single Mongo-only STUDENT is retained unchanged. This '
      + 'approval authorises NO write and NO deletion.',
  },
  'D7.6': {
    approvedBy: 'operator -- conservative-migration work order 2026-10-20',
    approvedAt: '2026-10-20',
    evidence:
      'Operator policy "replace conflicting target records only when the particular record/change '
      + 'has explicit approval". The 2 inactive-state conflicts are staged as conflicts and both '
      + 'target users are left untouched; no replacement is authorised.',
  },
  D9: {
    approvedBy: 'operator -- conservative-migration work order 2026-10-20',
    approvedAt: '2026-10-20',
    evidence:
      'Operator policy "defer sessions, schedules, lobbies, attendance ... if their required '
      + 'references, consumers, or transformations are unresolved", corroborated by '
      + 'bridges.mjs IMPLEMENTATION_STATUS (no normaliser, resolver, write engine or rollback). '
      + 'These collections are out of scope; this approval authorises NO writes.',
  },
  D1: {
    approvedBy: 'operator -- ruling delivered 2026-10-21 (Option A)',
    approvedAt: '2026-10-21',
    evidence:
      'Operator ruling: "Approve Option A. Map source 2025-2026 to target numeric 2026 using the '
      + 'explicit end-year rule. Insert zero AcademicTerms records because the target already has '
      + 'the correct term." Live read-only verification (2026-10-21) against uniconnect_migration_reader: '
      + 'information_schema reports academic_terms.academic_year as character varying(20), and the '
      + 'single row holds "2025-2026" with status ACTIVE; start/end dates are 2025-08-31T17:30Z / '
      + '2026-08-30T17:30Z (2025-09-01..2026-08-31 ICT), i.e. an academic year ENDING in 2026. '
      + 'Verified live target (read-only): academicTerms has exactly one doc, _id "term-active", '
      + 'academicYear 2026 -- already the correct end-year. Option B is rejected because '
      + 'Number("2025-2026") === 0 in the current DTO consumers. ACTION SCOPE: this approval '
      + 'authorises ZERO inserts for academicTerms; the target document is already correct and is '
      + 'preserved untouched. The source label "2025-2026" is retained as lineage only. No write of '
      + 'any kind is authorised by this entry.',
  },
  D8: {
    approvedBy: 'operator -- explicit approval 2026-10-24',
    approvedAt: '2026-10-24',
    evidence:
      'Operator approval: Create MongoDB sections document for source section CT. Read-only verification '
      + '(2026-10-24): Neon sections table contains CT with section_id 029878c5-d51d-4a0a-8fb1-99642ab4dee1; '
      + '50 teaching_assignments reference this section_id; MongoDB sections collection holds only A, B, C -- '
      + 'CT absent. Application code depends on sections collection for clash detection '
      + '(app/api/teaching-assignments/route.ts:69) and sectionName lookup (app/api/schedules/route.ts:219, '
      + 'app/api/sessions/route.ts:24). ACTION SCOPE: authorises creation of ONE sections document with '
      + '_id derived from source section_id, sectionName CT. No other collections, no writes to existing '
      + 'data, no credential or gate changes.',
  },
  D2: {
    approvedBy: 'operator -- explicit approval 2026-10-24',
    approvedAt: '2026-10-24',
    evidence:
      'Unit crosswalk approved: code-based matching (unitName is not unique). Retain all 10 existing Mongo units '
      + '(FC, FCS, FCST, FIS, ITSM, ADMIN, FINANCE, DNS, DNL, STUDENT_AFFAIRS); do NOT create DL. Defer the four '
      + 'empty duplicate-name stubs ADM/FIN/NS/SA (0 courses, 0 majors, 0 staff each; deferring strands zero '
      + 'records). DL ("Department of Language") carries 7 courses and 4 staff and has NO target equivalent; it is '
      + 'a distinct unit from NL/DNL and must NOT be merged. DL-linked source records are held as DEFER. No unit is '
      + 'renamed, deleted, or merged. Crosswalk: DA->ADMIN, DF->FINANCE, DSA->STUDENT_AFFAIRS, DNS->DNS, NL->DNL, '
      + 'FC/FCS/FCST/FIS/ITSM->themselves.',
  },
  'D5_D10': {
    approvedBy: 'operator -- explicit approval 2026-10-24',
    approvedAt: '2026-10-24',
    evidence:
      'CourseMeetingRequirements approved: stage ALL 87 source rows verbatim (77 LECTURE + 10 LAB). Do NOT '
      + 'canonicalise production CMR yet. Preserve the 14 duplicate LECTURE keys; retain the 10 LAB rows as LAB. '
      + 'Do not overwrite the 68 target docs (EX-CMR-CONSTANT HOLD pending academic-owner ruling). No canonical '
      + 'value may be invented. Production canonicalisation deferred pending owner ruling on 14 conflicts and 4 '
      + 'type-label discrepancies.',
  },
  D6: {
    approvedBy: 'operator -- explicit approval 2026-10-24',
    approvedAt: '2026-10-24',
    evidence:
      'Teaching assignments approved: quarantine the 14 seeded assignments (with pre-images) THEN import the 212 '
      + 'source assignments. Require ZERO duplicate (termId, courseId, sectionId) triples before success. Neon UUID '
      + 'as _id requires separate approval. No seeded assignment silently dropped or overwritten; each quarantined '
      + 'and documented. Group members (33 references) must resolve 100%; all 14 groups present.',
  },
  'D7.1': {
    approvedBy: 'operator -- explicit approval 2026-10-24',
    approvedAt: '2026-10-24',
    evidence:
      'D7.1 approved: 14 Neon STAFF users absent from target with NO staff_no; no natural key exists to derive '
      + 'target _id. All 14 are DEFERRED; no account created, no _id fabricated. Zero rows dropped.',
  },
  'D7.2': {
    approvedBy: 'operator -- explicit approval 2026-10-24',
    approvedAt: '2026-10-24',
    evidence:
      'D7.2 approved: 16 Neon STAFF users absent from target, each with staff_no; target _id derivable as '
      + 'user-STF{staffNo} but account creation requires explicit policy. All 16 are DEFERRED with derivable _id '
      + 'recorded for audit. No account inserted. Baseline stated 13; live source shows 16. Zero rows dropped.',
  },
  'D7.3': {
    approvedBy: 'operator -- explicit approval 2026-10-24',
    approvedAt: '2026-10-24',
    evidence:
      'D7.3 approved: 15 Neon STUDENT users absent from target, each with roll_no; target _id derivable as '
      + 'user-{rollNo} but account creation requires explicit policy. All 15 are DEFERRED with derivable _id '
      + 'recorded for audit. No account inserted. Baseline stated 14; live source shows 15. Zero rows dropped.',
  },
  'D7.4': {
    approvedBy: 'operator -- explicit approval 2026-10-24',
    approvedAt: '2026-10-24',
    evidence:
      'D7.4 approved: 2 Neon SYSTEM_ADMIN users absent from target (admin@unicconnect.com, nyiminyan0099@gmail.com). '
      + 'Neither is staff or student; no staff_no/roll_no exists and NO _id can be derived. Both DEFERRED pending '
      + 'explicit SYSTEM_ADMIN account-creation policy. Baseline stated 1; live source shows 2. Zero rows dropped.',
  },
};

/** @type {Record<string, {status:string,title:string,blocks:string[],options?:string[],note?:string}>} */
export const DECISIONS = Object.fromEntries(
  Object.entries(DECISION_DEFS).map(([id, def]) => {
    const approval = DECISION_APPROVALS[id] || null;
    if (approval) {
      for (const field of ['approvedBy', 'approvedAt', 'evidence']) {
        if (typeof approval[field] !== 'string' || approval[field].trim() === '') {
          throw new Error(`decision ${id} carries an approval without a complete audit trail (${field})`);
        }
      }
    }
    return [
      id,
      {
        status: approval ? APPROVED : OPEN,
        ...def,
        blocks: phasesForDecision(id),
        ...(approval ? { approval } : {}),
      },
    ];
  }),
);

/**
 * PROPOSED DECISIONS -- pending operator review.
 *
 * These are NOT merged into DECISION_APPROVALS and do NOT auto-approve any
 * phase. The derived `DECISIONS` status is built only from
 * `DECISION_APPROVALS`, so every decision below stays OPEN and its dependent
 * phases stay BLOCKED until the operator reviews the evidence and manually
 * moves an entry into `DECISION_APPROVALS`.
 *
 * Each proposal carries the same audit-trail shape as DECISION_APPROVALS
 * (approvedBy / approvedAt / evidence) so it can be copied verbatim once
 * approved. `approvedBy` is a placeholder pending the operator's name.
 * `approvedAt` is the proposal date, not an approval date.
 *
 * Nothing here silently drops rows, fabricates identifiers, invents mappings,
 * or rewrites relationships. Every disposition is INSERT / MATCH / UPDATE /
 * CONFLICT / DEFER as computed by the reconciliation engine.
 */
// ============================================================================

export const PROPOSED_DATE = '2026-10-24';
export const PROPOSED_BY = 'PROPOSED -- pending operator review';

/** @type {Record<string, {approvedBy:string, approvedAt:string, evidence:string}>} */
export const DECISION_PROPOSALS = {
  'D7.1': {
    approvedBy: PROPOSED_BY,
    approvedAt: PROPOSED_DATE,
    evidence:
      'Read-only reconciliation against uniconnect_clone (2026-10-24): 14 Neon users with role STAFF are '
      + 'absent from the target and have NO staff_no in the staff table, so no natural key exists from which to '
      + 'derive the target _id ("user-" + staff_no). Per the "never fabricate an identifier" rule, no _id is '
      + 'proposed and no account is created. All 14 are DISPOSITION=DEFER pending an explicit D7.x '
      + 'account-creation policy. Source accounts (names redacted): thida@gmail.com, hninwaidl@gmail.com, '
      + 'thandar@gmail.com, theinthein@gmail.com, zawmin@gmail.com, nwenwe@gmail.com, moethiri@gmail.com, '
      + 'eiei@gmail.com, hninwai.fc@gmail.com, khinkhinmya@gmail.com, aungmindl@gmail.com, yeyint@gmail.com, '
      + 'htetlin@gmail.com, naylin@gmail.com. Zero rows dropped.',
  },
  'D7.2': {
    approvedBy: PROPOSED_BY,
    approvedAt: PROPOSED_DATE,
    evidence:
      'Read-only reconciliation against uniconnect_clone (2026-10-24): 16 Neon STAFF users are absent from the '
      + 'target but each carries a staff_no, so the target _id is DETERMINISTICALLY derivable as user-STF{staffNo} '
      + '(the verified target id convention). Examples: STF044->user-STF044, STF0030->user-STF0030, STF049->user-STF049. '
      + 'The derivation is documented, not invented; however account creation still requires an explicit D7.x '
      + 'policy, so all 16 are DISPOSITION=DEFER with the derivable _id recorded for audit. No account is inserted. '
      + 'Baseline stated 13; live source shows 16 (+3: STF0031, STF045, STF047). Zero rows dropped.',
  },
  'D7.3': {
    approvedBy: PROPOSED_BY,
    approvedAt: PROPOSED_DATE,
    evidence:
      'Read-only reconciliation against uniconnect_clone (2026-10-24): 15 Neon STUDENT users are absent from the '
      + 'target but each carries a roll_no, so the target _id is DETERMINISTICALLY derivable as user-{rollNo slug} '
      + '(the verified target id convention). Examples: USTGO-3000->user-USTGO-3000, UCSTGO-3352->user-UCSTGO-3352. '
      + 'Account creation requires an explicit D7.x policy, so all 15 are DISPOSITION=DEFER with the derivable _id '
      + 'recorded for audit. No account is inserted. Baseline stated 14; live source shows 15 (+1). Zero rows dropped.',
  },
  'D7.4': {
    approvedBy: PROPOSED_BY,
    approvedAt: PROPOSED_DATE,
    evidence:
      'Read-only reconciliation against uniconnect_clone (2026-10-24): 2 Neon SYSTEM_ADMIN users are absent from '
      + 'the target (admin@unicconnect.com, nyiminyan0099@gmail.com). Neither is a staff member or a student, so no '
      + 'staff_no or roll_no exists and NO target _id can be derived -- any id would be invented and is therefore not '
      + 'proposed. Both are DISPOSITION=DEFER pending an explicit SYSTEM_ADMIN account-creation policy. Baseline '
      + 'stated 1; live source shows 2 (+1). Zero rows dropped.',
  },
  D2: {
    approvedBy: PROPOSED_BY,
    approvedAt: PROPOSED_DATE,
    evidence:
      'Unit crosswalk is code-based (unitName is not unique; ADM/DA, DF/FIN, DSA/SA, DNS/NS collide by name). '
      + 'Retain all 10 existing Mongo units (FC, FCS, FCST, FIS, ITSM, ADMIN, FINANCE, DNS, DNL, STUDENT_AFFAIRS); '
      + 'do NOT create DL. Defer the four empty duplicate-name stubs ADM/FIN/NS/SA (0 courses, 0 majors, 0 staff each; '
      + 'deferring strands zero records). DL ("Department of Language") carries 7 courses and 4 staff and has NO '
      + 'target equivalent; it is a distinct unit from NL/DNL ("Department of Natural Language", 0/0/0) and must NOT '
      + 'be merged into it absent new evidence. DL-linked source records therefore cannot be assigned a unitId and are '
      + 'held as DEFER. No unit is renamed, deleted, or merged. Crosswalk mapping (DA->ADMIN, DF->FINANCE, '
      + 'DSA->STUDENT_AFFAIRS, DNS->DNS, NL->DNL, FC/FCS/FCST/FIS/ITSM->themselves) is recorded but not applied '
      + 'until this decision is approved.',
  },
  'D5_D10': {
    approvedBy: PROPOSED_BY,
    approvedAt: PROPOSED_DATE,
    evidence:
      'CourseMeetingRequirements: stage ALL 87 source rows verbatim (source-faithful staging) -- 77 LECTURE + 10 LAB. '
      + 'Do NOT canonicalise production CMR yet. Preserve the 14 duplicate LECTURE keys (CS-3124, CS-3223, CS-4126, '
      + 'CST-1123, CST-1234, CST-2123, CST-2224, CST-3112, CST-3254, CST-4112, CT-3135, CT-3231, CT-3233, CT-4134) -- '
      + 'the live source dropped uq_course_meeting_requirements and replaced it with the enforce_cmr_total_4 trigger, '
      + 'so both conflicting rows per course are legitimate. Retain the 10 LAB rows as LAB (do not silently retype to '
      + 'LECTURE). Do not overwrite the 68 target docs (which hold the uniform 2x2 constant) -- EX-CMR-CONSTANT is '
      + 'HOLD pending an academic-owner ruling. No canonical value may be invented. Production canonicalisation '
      + '(cmr-<CODE>-<TYPE> ids collapsing duplicates) is deferred until D5_D10 is approved and an owner rules on the '
      + '14 conflicts and 4 type-label discrepancies.',
  },
  D6: {
    approvedBy: PROPOSED_BY,
    approvedAt: PROPOSED_DATE,
    evidence:
      'Teaching assignments: 212 source assignments vs 14 seeded target assignments. All 14 seeded '
      + '(termId, courseId, sectionId) triples overlap source triples, and the target has NO unique index on the '
      + 'triple. Quarantine the 14 seeded assignments (captured with pre-images so they can be restored) THEN import '
      + 'the 212 source assignments. Require ZERO duplicate (termId, courseId, sectionId) triples before success. '
      + 'Using a Neon UUID as _id is a collection-specific exception requiring separate approval -- an _id change does '
      + 'not resolve a business-key collision. No seeded assignment is silently dropped or overwritten; each is '
      + 'quarantined and documented. Group members (33 references) must resolve 100%; all 14 groups present.',
  },
};

/** All decisions that gate a given phase. Derived from PHASE_PREREQUISITES. */
export function decisionsForPhase(phaseId) {
  return [...(PHASE_PREREQUISITES[phaseId] || [])];
}

/** Returns the subset of `ids` that are not APPROVED. Never assumes approval. */
export function openDecisions(ids = Object.keys(DECISIONS)) {
  return ids.filter((id) => (DECISIONS[id]?.status ?? OPEN) !== APPROVED);
}

export class DecisionsOpenError extends Error {
  constructor(id, open) {
    super(`BLOCKED: unresolved administrator decision(s) for ${id}: ${open.join(', ')}`);
    this.name = 'DecisionsOpenError';
    this.code = 'DECISIONS_OPEN';
    this.open = open;
  }
}

/** Throws unless every decision in `ids` is APPROVED. `allowOpen` is for reporting only. */
export function assertApproved(ids, { allowOpen = false } = {}) {
  const open = openDecisions(ids);
  if (open.length > 0 && !allowOpen) throw new DecisionsOpenError(ids.join(','), open);
  return open;
}

/**
 * Distinct phase states. There is no PASS state, because no phase can execute.
 */
export const PHASE_STATE = {
  BLOCKED_DECISIONS: 'BLOCKED_DECISIONS',
  BLOCKED_NO_VERIFIED_CLONE: 'BLOCKED_NO_VERIFIED_CLONE',
  NOT_RUN: 'NOT_RUN',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
};

/**
 * Consistency assertions over the register. Returns problems instead of throwing
 * so both the CLI and pure tests can use it.
 * @returns {{ ok: boolean, problems: string[] }}
 */
export function validateRegister(knownPhaseIds = PHASE_IDS) {
  const problems = [];
  const known = new Set(knownPhaseIds);

  for (const phaseId of Object.keys(PHASE_PREREQUISITES)) {
    if (!known.has(phaseId)) problems.push(`prerequisite list references unknown phase ${phaseId}`);
    const seen = new Set();
    for (const id of PHASE_PREREQUISITES[phaseId]) {
      if (!DECISION_DEFS[id]) problems.push(`phase ${phaseId} references unknown decision ${id}`);
      if (seen.has(id)) problems.push(`phase ${phaseId} lists decision ${id} more than once`);
      seen.add(id);
    }
  }

  for (const id of Object.keys(DECISION_DEFS)) {
    const referenced = PHASE_IDS.some((phase) => PHASE_PREREQUISITES[phase].includes(id));
    if (!referenced && !NON_PHASE_DECISIONS.includes(id)) {
      problems.push(`decision ${id} is not referenced by any phase and is not a declared non-phase decision`);
    }
  }

  for (const id of NON_PHASE_DECISIONS) {
    if (!DECISION_DEFS[id]) problems.push(`non-phase decision ${id} is not declared`);
  }

  // Approval audit trail: an approval must name its approver, date and evidence,
  // must reference a registered decision, and must actually be reflected in the
  // derived status. A decision can never be APPROVED without such an entry.
  for (const [id, a] of Object.entries(DECISION_APPROVALS)) {
    if (!DECISION_DEFS[id]) problems.push(`approval recorded for unknown decision ${id}`);
    const fieldsOk = a && ['approvedBy', 'approvedAt', 'evidence']
      .every((f) => typeof a[f] === 'string' && a[f].trim() !== '');
    if (!fieldsOk) problems.push(`decision ${id} approval is missing approvedBy/approvedAt/evidence`);
    if (DECISIONS[id]?.status !== APPROVED) problems.push(`decision ${id} has an approval but is not APPROVED`);
  }
  for (const id of Object.keys(DECISIONS)) {
    if (DECISIONS[id].status === APPROVED && !DECISION_APPROVALS[id]) {
      problems.push(`decision ${id} is APPROVED without an audit-trail entry`);
    }
  }

  // Approved-policy assertions: these must not silently regress.
  if (!PHASE_PREREQUISITES.P2.includes('D1')) problems.push('P2 must depend on D1');
  if (!PHASE_PREREQUISITES.P4.includes('D2')) problems.push('P4 must depend on D2');

  const expected = 14;
  const actual = Object.keys(DECISION_DEFS).length;
  if (actual !== expected) problems.push(`expected ${expected} registered decisions, found ${actual}`);

  return { ok: problems.length === 0, problems };
}

/**
 * Phase verdict derived purely from the register and the clone-verification
 * result. In this environment clone verification is always false.
 */
export function phaseState(phaseId, { cloneVerified = false } = {}) {
  const validation = validateRegister();
  if (!validation.ok) return PHASE_STATE.VALIDATION_FAILED;
  const open = openDecisions(decisionsForPhase(phaseId));
  if (open.length > 0) return PHASE_STATE.BLOCKED_DECISIONS;
  if (!cloneVerified) return PHASE_STATE.BLOCKED_NO_VERIFIED_CLONE;
  return PHASE_STATE.NOT_RUN;
}

/** Phase verdict derived purely from the register. */
export function phaseGate(phaseId, ctx = {}) {
  const ids = decisionsForPhase(phaseId);
  const open = openDecisions(ids);
  return {
    phaseId,
    decisions: ids,
    open,
    blocked: open.length > 0,
    status: phaseState(phaseId, ctx),
  };
}
