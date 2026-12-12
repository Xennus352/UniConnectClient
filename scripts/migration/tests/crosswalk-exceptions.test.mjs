// Pure offline tests for the unit crosswalk and the migration exception register.
// No database, no network. Pins the operator's 2026-10-21 ruling so it cannot drift.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UNIT_CROSSWALK_PROPOSED,
  UNIT_CROSSWALK_STATUS,
  EXISTING_MONGO_UNITS,
  MIGRATION_EXCEPTIONS,
} from '../bridges.mjs';

// The 15 live source codes verified read-only on 2026-10-21.
const SOURCE_CODES = ['ADM', 'DA', 'DF', 'DL', 'DNS', 'DSA', 'FC', 'FCS', 'FCST',
  'FIN', 'FIS', 'ITSM', 'NL', 'NS', 'SA'];

// The four empty duplicate-name stubs the operator deferred, plus DL.
const DEFERRED = ['ADM', 'FIN', 'NS', 'SA', 'DL'];

test('the crosswalk covers every live source code and nothing else', () => {
  assert.deepEqual(Object.keys(UNIT_CROSSWALK_PROPOSED).sort(), [...SOURCE_CODES].sort());
});

test('the four empty duplicate-name stubs and DL are DEFERRED (null), not mapped', () => {
  for (const code of DEFERRED) {
    assert.equal(UNIT_CROSSWALK_PROPOSED[code], null, `${code} must be deferred`);
    assert.ok(UNIT_CROSSWALK_STATUS[code], `${code} needs a documented reason`);
  }
  // The operator forbade silently declaring the twins equivalent: the empty code
  // must never resolve to the same target as its data-bearing twin.
  const twins = [['ADM', 'DA'], ['FIN', 'DF'], ['NS', 'DNS'], ['SA', 'DSA']];
  for (const [empty, bearer] of twins) {
    assert.equal(UNIT_CROSSWALK_PROPOSED[empty], null, `${empty} must not be mapped`);
    assert.ok(UNIT_CROSSWALK_PROPOSED[bearer], `${bearer} is the data-bearing twin and may map`);
    assert.notEqual(UNIT_CROSSWALK_PROPOSED[empty], UNIT_CROSSWALK_PROPOSED[bearer]);
  }
});

test('DL and DNL stay distinct: DL is never merged into NL/DNL', () => {
  assert.equal(UNIT_CROSSWALK_PROPOSED.DL, null);
  assert.equal(UNIT_CROSSWALK_PROPOSED.NL, 'DNL');
  assert.equal(UNIT_CROSSWALK_STATUS.DL.state, 'UNRESOLVED_NO_TARGET');
});

test('deterministic mappings point only at units that already exist in the target', () => {
  for (const [src, dst] of Object.entries(UNIT_CROSSWALK_PROPOSED)) {
    if (!dst) continue;
    assert.ok(EXISTING_MONGO_UNITS.includes(dst),
      `${src} -> ${dst} must not invent a unit that is absent from the target`);
  }
});

test('every null crosswalk entry has an explanatory status, and vice versa', () => {
  const nulls = Object.entries(UNIT_CROSSWALK_PROPOSED).filter(([, v]) => !v).map(([k]) => k).sort();
  assert.deepEqual(Object.keys(UNIT_CROSSWALK_STATUS).sort(), nulls);
});

test('the exception register is well-formed and covers the four ruled categories', () => {
  const ids = MIGRATION_EXCEPTIONS.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, 'exception ids must be unique');
  for (const e of MIGRATION_EXCEPTIONS) {
    assert.ok(e.id && e.kind && e.disposition && e.policy, `${e.id} is incomplete`);
    assert.ok(typeof e.affected === 'number' && e.affected > 0, `${e.affected} must be a positive count`);
  }
  // The operator named four categories that must be explicitly recorded.
  for (const id of ['EX-CMR-CONSTANT', 'EX-CMR-CONFLICT-14', 'EX-CMR-LAB-10', 'EX-UNIT-DL']) {
    assert.ok(ids.includes(id), `${id} must be registered`);
  }
  // The 14 conflicting codes and the 10 LAB codes are recorded verbatim.
  const conflict = MIGRATION_EXCEPTIONS.find((e) => e.id === 'EX-CMR-CONFLICT-14');
  assert.equal(conflict.affected, 14);
  assert.ok(conflict.policy.includes('CS-3124') && conflict.policy.includes('CT-4134'));
  const lab = MIGRATION_EXCEPTIONS.find((e) => e.id === 'EX-CMR-LAB-10');
  assert.equal(lab.affected, 10);
  assert.match(lab.policy, /reclassification/i);
  assert.match(lab.disposition, /RETAIN AS LAB/i);
  assert.match(lab.disposition, /do not silently retype/i);
});

test('no exception authorises a write or a deletion', () => {
  // A destructive verb is only acceptable when it is explicitly NEGATED -- e.g.
  // "PRESERVE -- never delete to reconcile a count difference" forbids deletion,
  // it does not authorise it. Strip negated spans, then flag any survivor.
  const NEGATED = /\b(never|do not|not|no|without|cannot|must not|forbids?|prohibits?|retained|preserve)\b[^.;]*\b(delete|drop|overwrite|replace|upsert)\b/gi;
  for (const e of MIGRATION_EXCEPTIONS) {
    for (const field of [e.disposition, e.policy]) {
      const residual = field.replace(NEGATED, '');
      assert.doesNotMatch(residual, /\b(delete|drop|overwrite|replace|upsert)\b/i,
        `${e.id} appears to authorise a destructive action: "${field}"`);
    }
  }
});
