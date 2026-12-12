// Pure offline tests for the decision register and phase gating.
// Asserts the single-source-of-truth wiring and that nothing is approved.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OPEN,
  APPROVED,
  PHASE_IDS,
  PHASE_PREREQUISITES,
  DECISIONS,
  DECISION_DEFS,
  DECISION_APPROVALS,
  NON_PHASE_DECISIONS,
  decisionsForPhase,
  openDecisions,
  assertApproved,
  DecisionsOpenError,
  validateRegister,
  phaseState,
  phaseGate,
  PHASE_STATE,
} from '../decisions.mjs';
import { PHASES, allPhaseStatuses, phaseById } from '../phases.mjs';

// The exact set the operator authorised. Pass 3 (2026-10-20) added D4 only,
// after independent review against database/migrations/*.sql plus the live
// target. Pass 7 (2026-10-21) added D1 only, after live read-only source
// access was granted and the academic-year column was verified as varchar(20)
// "2025-2026". Passes 5-7 (2026-10-24) added D8, D2, D5_D10, D6 and D7.1-D7.4
// after the operator recorded explicit approvals with complete audit trails.
// SESSIONS_ROUTE is the only remaining OPEN decision (non-phase, application-code
// issue). This list is pinned on purpose: any further approval is a deliberate,
// reviewed change to this test, not something that can drift in unnoticed.
const OPERATOR_APPROVED = ['D1', 'D2', 'D4', 'D5_D10', 'D6', 'D7.1', 'D7.2', 'D7.3', 'D7.4', 'D7.5', 'D7.6', 'D8', 'D9'];

test('exactly 14 decisions are registered and only the operator-approved set is APPROVED', () => {
  assert.equal(Object.keys(DECISIONS).length, 14);
  const approved = [];
  for (const [id, d] of Object.entries(DECISIONS)) {
    if (d.status === APPROVED) {
      approved.push(id);
      // An approval is only real if it carries a complete audit trail.
      const a = d.approval;
      assert.ok(a && typeof a.approvedBy === 'string' && a.approvedBy.trim(), `${id} approval needs approvedBy`);
      assert.ok(a && typeof a.approvedAt === 'string' && a.approvedAt.trim(), `${id} approval needs approvedAt`);
      assert.ok(a && typeof a.evidence === 'string' && a.evidence.trim(), `${id} approval needs evidence`);
    } else {
      assert.equal(d.status, OPEN, `${id} must ship OPEN unless the operator approved it`);
      assert.equal('approval' in d, false, `${id} must not carry an approval payload`);
    }
  }
  assert.deepEqual(approved.sort(), [...OPERATOR_APPROVED].sort());
  assert.equal(openDecisions().length, 14 - OPERATOR_APPROVED.length);
});

test('the pinned approval set never silently grows', () => {
  assert.deepEqual(Object.keys(DECISION_APPROVALS).sort(), [...OPERATOR_APPROVED].sort());
  for (const id of OPERATOR_APPROVED) {
    assert.equal(DECISIONS[id].status, APPROVED, `${id} should be APPROVED`);
    assert.equal(DECISIONS[id].approval.approvedBy.startsWith('operator'), true);
  }
});

test('the register is internally consistent', () => {
  const r = validateRegister();
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
});

test('P2 depends on D1 and P4 depends on D2 (the previous drift is fixed)', () => {
  assert.ok(decisionsForPhase('P2').includes('D1'));
  assert.ok(decisionsForPhase('P4').includes('D2'));
  assert.ok(DECISIONS.D1.blocks.includes('P2'), 'D1.blocks must be derived to include P2');
  assert.ok(DECISIONS.D2.blocks.includes('P4'), 'D2.blocks must be derived to include P4');
  assert.deepEqual(decisionsForPhase('P1'), ['D1', 'D2', 'D4', 'D8']);
});

test('block lists are derived from PHASE_PREREQUISITES, not hand-written', () => {
  for (const id of Object.keys(DECISION_DEFS)) {
    const expected = PHASE_IDS.filter((p) => PHASE_PREREQUISITES[p].includes(id));
    assert.deepEqual([...DECISIONS[id].blocks], expected, `${id}.blocks must be derived`);
  }
  // Descriptive defs must not carry wiring of their own.
  for (const def of Object.values(DECISION_DEFS)) {
    assert.equal('blocks' in def, false);
    assert.equal('status' in def, false);
  }
});

test('SESSIONS_ROUTE is declared as a non-phase decision', () => {
  assert.ok(NON_PHASE_DECISIONS.includes('SESSIONS_ROUTE'));
  assert.deepEqual([...DECISIONS.SESSIONS_ROUTE.blocks], []);
});

test('openDecisions never assumes approval', () => {
  // SESSIONS_ROUTE is the only genuinely OPEN decision (application-code issue;
  // it gates no phase), so it must not be assumed approved.
  assert.deepEqual(openDecisions(['SESSIONS_ROUTE']), ['SESSIONS_ROUTE']);
  // Every phase-gating decision is operator-approved, so none is open...
  assert.deepEqual(openDecisions(['D9']), []);
  assert.deepEqual(assertApproved(['D9']), []);
  assert.deepEqual(openDecisions(['D1']), []);
  assert.deepEqual(assertApproved(['D1']), []);
  // ...but an OPEN one still throws, even when approval is "allowed for reporting".
  assert.throws(() => assertApproved(['SESSIONS_ROUTE']), (e) => e instanceof DecisionsOpenError && e.code === 'DECISIONS_OPEN');
  assert.deepEqual(assertApproved(['SESSIONS_ROUTE'], { allowOpen: true }), ['SESSIONS_ROUTE']);
});

test('phaseState distinguishes BLOCKED_DECISIONS from BLOCKED_NO_VERIFIED_CLONE', () => {
  // P0 has no prerequisite decisions, so the only blocker is the missing clone.
  assert.equal(phaseState('P0'), PHASE_STATE.BLOCKED_NO_VERIFIED_CLONE);
  assert.equal(phaseState('P0', { cloneVerified: true }), PHASE_STATE.NOT_RUN);
  // Every phase-gating decision is operator-approved, so P1's only blocker is
  // the missing verified clone.
  assert.equal(phaseState('P1'), PHASE_STATE.BLOCKED_NO_VERIFIED_CLONE);
  // BLOCKED_DECISIONS is still a real state: it arises whenever a phase has an
  // OPEN prerequisite (currently none do, since SESSIONS_ROUTE gates no phase).
  assert.equal(Object.values(PHASE_STATE).includes(PHASE_STATE.BLOCKED_DECISIONS), true);
});

test('phaseGate reports the wiring and a blocked status', () => {
  const gate = phaseGate('P2');
  assert.deepEqual(gate.decisions, decisionsForPhase('P2'));
  assert.deepEqual(gate.open, []);
  assert.equal(gate.blocked, false, 'no open decisions means not decision-blocked');
  assert.equal(gate.status, PHASE_STATE.BLOCKED_NO_VERIFIED_CLONE, 'still blocked by the missing verified clone');
});

test('there is no executable phase and no PASS state', () => {
  for (const id of PHASE_IDS) {
    const s = phaseState(id, { cloneVerified: true });
    assert.notEqual(s, 'PASS');
    assert.notEqual(s, 'OK');
    assert.ok(Object.values(PHASE_STATE).includes(s), `${id} returned an unknown state ${s}`);
  }
  const statuses = allPhaseStatuses({ cloneVerified: false });
  assert.equal(statuses.length, PHASES.length);
  for (const s of statuses) {
    assert.equal(s.liveAuthorized, false);
    assert.ok([PHASE_STATE.BLOCKED_DECISIONS, PHASE_STATE.BLOCKED_NO_VERIFIED_CLONE].includes(s.status));
  }
  assert.equal(phaseById('P0').cloneOnly, true);
});
