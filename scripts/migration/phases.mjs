// ============================================================================
// Phase definitions and gating. Live execution is NOT authorized for any phase.
//
// Phase -> decision wiring is NOT declared here: it is derived from the single
// source of truth in decisions.mjs (`PHASE_PREREQUISITES`). There is no
// per-phase `decisions` array, so the two representations cannot disagree.
//
// While any prerequisite decision is OPEN the phase is BLOCKED and the CLI
// refuses to run it -- there is no override flag. With no verified clone, a
// phase whose decisions are all APPROVED still reports BLOCKED_NO_VERIFIED_CLONE
// (never NOT RUN and never a pass).
// ============================================================================

import { PHASE_STATE, decisionsForPhase, openDecisions, phaseState } from './decisions.mjs';

export const PHASES = [
  {
    id: 'P0',
    title: 'Disposable-clone backup and verified restore',
    cloneOnly: true,
    actions: ['create a backup of the clone', 'RESTORE it into a scratch database', 'read back and compare counts/keysets', 'capture pre-images'],
    assertions: ['restored object counts equal the backup', 'read-back reconcile shows zero differences', 'pre-image store is retrievable'],
    rollbackProof: 'a test restore reproduces the baseline; the restore is logged',
    noGo: ['backup without a restore verification', 'any live write', 'restore count mismatch'],
  },
  {
    id: 'P1',
    title: 'Lookup tables (roles, positions, majors, semesters, units, sections, terms, exam types)',
    cloneOnly: true,
    actions: ['load lookup rows', 'apply the approved unit crosswalk (code-based)', 'create section-CT only if approved'],
    assertions: [
      'under the described option: units = 11 (all 10 existing retained + exactly one new DL)',
      'crosswalk accounts for all 15 source unit codes; no unitName matching',
      'sections = 4 (A, B, C, CT) only if D8 approved',
      'exam-type mapping applied only if D4 approved',
    ],
    rollbackProof: 'insert-only rows are deletable only with pre-images (which are DENIED); no update rollback is implemented',
    noGo: ['open D1/D2/D4/D8', 'any unitName-based matching', 'renaming or deleting an existing unit'],
  },
  {
    id: 'P2',
    title: 'Users, staff, students',
    cloneOnly: true,
    actions: ['reconcile users by normalized email', 'reconcile students by rollNo', 'apply per-account decisions exactly as recorded'],
    assertions: [
      'users: 312 source = 270 matched + 42 source-only; target 271 = 270 matched + 1 target-only',
      'students: 254 source = 239 matched + 15 source-only; target 241 = 239 matched + 2 target-only',
      'the 15th source-only student row is attached to an existing user, not a new duplicate user',
      'no credential or hash is written or rehashed',
    ],
    rollbackProof: 'ROLLBACK NOT IMPLEMENTED: update rollback would require lossless pre-images, which are DENIED',
    noGo: ['any activation without explicit approval', 'any credential rewrite', 'a string academicYear reaching a numeric DTO field'],
  },
  {
    id: 'P3',
    title: 'Courses and CMR',
    cloneOnly: true,
    actions: ['reconcile courses by courseCode', 'stage ALL 87 source CMR rows verbatim', 'canonicalise production CMR only after approval'],
    assertions: ['all 87 source rows accounted for in staging', 'the 14 duplicate LECTURE keys are preserved and visible', 'all 10 LAB-only rows and the 5 target-only LECTURE keys are listed', 'no existing target CMR value overwritten'],
    rollbackProof: 'staging removed by manifest; production rows must never be overwritten (no update rollback is implemented)',
    noGo: ['canonicalisation before staging validation', 'any overwrite', 'invented canonical values'],
  },
  {
    id: 'P4',
    title: 'Teaching assignments and groups',
    cloneOnly: true,
    actions: ['quarantine/replace/reconcile the 14 seeded assignments per approval', 'import the 212 source assignments', 'remap group members'],
    assertions: ['ZERO duplicate (termId,courseId,sectionId) triples', '100% of the 33 group-member references resolve', 'all 14 groups present'],
    rollbackProof: 'ROLLBACK NOT IMPLEMENTED: quarantined docs cannot be restored without lossless pre-images, which are DENIED',
    noGo: ['any duplicate business triple', 'any unresolved member', 'unapproved Neon-UUID-as-_id'],
  },
  {
    id: 'P5',
    title: 'Historical timetable, sessions and attendance',
    cloneOnly: true,
    deferred: true,
    actions: ['inventory source fields, route consumers and DTOs before proposing materialisation'],
    assertions: ['not applicable while deferred'],
    rollbackProof: 'not applicable while deferred',
    noGo: ['no consumers', 'missing relationship transforms', 'stale /api/sessions field selector unfixed'],
  },
  {
    id: 'P6',
    title: 'Indexes and constraints',
    cloneOnly: true,
    actions: ['create and test indexes on the clone only'],
    assertions: ['duplicate checks clean after P0-P4', 'index build succeeds', 'queries verified'],
    rollbackProof: 'drop the created indexes on the clone',
    noGo: ['duplicates present', 'untested index', 'any live index change'],
  },
  {
    id: 'P7',
    title: 'Rollback and clone acceptance rehearsal',
    cloneOnly: true,
    actions: ['test interrupted phases', 'test reruns and idempotency', 'test rollback after partial commit'],
    assertions: ['rollback restores the clone to the exact baseline (counts, keysets, indexes, hashes)'],
    rollbackProof: 'ROLLBACK NOT IMPLEMENTED: no execution engine exists; a rehearsal cannot be claimed',
    noGo: ['any write that overwrites a pre-existing document without a recoverable pre-image'],
  },
];

export function phaseById(id) {
  return PHASES.find((p) => p.id === id);
}

/**
 * Status for one phase, derived from the register (single source of truth) and
 * from the clone-verification result. Never returns a runnable state.
 * @param {{ id: string, title: string, cloneOnly?: boolean, deferred?: boolean }} phase
 * @param {{ cloneVerified?: boolean }} [ctx]
 */
export function phaseStatus(phase, ctx = {}) {
  const decisions = decisionsForPhase(phase.id);
  const open = openDecisions(decisions);
  return {
    id: phase.id,
    title: phase.title,
    decisions,
    openDecisions: open,
    status: phaseState(phase.id, { cloneVerified: Boolean(ctx.cloneVerified) }),
    liveAuthorized: false,
    cloneOnly: phase.cloneOnly !== false,
    deferred: Boolean(phase.deferred),
  };
}

export function allPhaseStatuses(ctx = {}) {
  return PHASES.map((phase) => phaseStatus(phase, ctx));
}

export { PHASE_STATE };
