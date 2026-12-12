// ============================================================================
// READ MODEL -- the source-table inventory and the exclusion assertion.
//
// These tests pin the COMPLETENESS claim: every live Neon table must be
// classified exactly once as READ, DEFERRED or EXCLUDED, with a reason, and no
// excluded table may have a counterpart in the target.
//
// Pure and offline: no database access.
// ============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFERRED_SOURCE_READS,
  EXCLUDED_SOURCE_TABLES,
  SOURCE_READS,
  TARGET_READS,
  assertCompleteSourceCoverage,
  assertExcludedTablesAbsent,
  listSourceTables,
  sourceTableInventory,
} from '../read-model.mjs';

// The 31 live tables in Neon `neondb`, measured 2026-10-22 from
// information_schema. Held here as a FIXTURE so the test states the claim
// explicitly and a change to the read model is visible as a test failure.
const LIVE_SOURCE_TABLES = [
  'academic_terms', 'attendance', 'class_schedules', 'class_sessions', 'cluster_nodes',
  'course_meeting_requirements', 'courses', 'exam_result_documents', 'exam_types',
  'generation_sessions', 'majors', 'merkle_roots', 'organizational_units', 'positions',
  'refresh_tokens', 'result_batches', 'roles', 'sections', 'semesters', 'staff',
  'staff_position_assignments', 'students', 'sync_config', 'sync_events',
  'teaching_assignment_group_members', 'teaching_assignment_groups', 'teaching_assignments',
  'time_slots', 'timetable_lobby_members', 'timetable_lobbies', 'users',
];

test('the inventory classifies EVERY live source table exactly once', () => {
  const inventory = sourceTableInventory();
  const seen = new Map();
  for (const item of inventory) {
    assert.ok(!seen.has(item.table), `${item.table} is classified more than once`);
    seen.set(item.table, item);
  }
  for (const table of LIVE_SOURCE_TABLES) {
    assert.ok(seen.has(table), `${table} is not classified by the read model`);
  }
  assert.equal(inventory.length, LIVE_SOURCE_TABLES.length,
    'the inventory must have exactly one entry per live table');
});

test('every classified table carries a disposition and a reason', () => {
  for (const item of sourceTableInventory()) {
    assert.ok(['READ', 'DEFERRED', 'EXCLUDED'].includes(item.disposition),
      `${item.table} has an unknown disposition`);
    assert.ok(item.reason && item.reason.length > 10,
      `${item.table} must explain how it is handled`);
  }
});

test('coverage fails closed when a live table is unclassified', () => {
  const ok = assertCompleteSourceCoverage(LIVE_SOURCE_TABLES);
  assert.equal(ok.ok, true, 'the real table list must be fully covered');
  assert.deepEqual(ok.missing, []);

  // A table nobody classified is a table the reconciliation cannot account for.
  const broken = assertCompleteSourceCoverage([...LIVE_SOURCE_TABLES, 'brand_new_table']);
  assert.equal(broken.ok, false);
  assert.deepEqual(broken.missing, ['brand_new_table']);
});

test('coverage reports a table the read model names but the source does not have', () => {
  const res = assertCompleteSourceCoverage(LIVE_SOURCE_TABLES.filter((t) => t !== 'time_slots'));
  assert.equal(res.ok, true, 'an extra classification is not a missing table');
  assert.deepEqual(res.extra, ['time_slots']);
});

test('time_slots is READ, not a silent gap', () => {
  // It used to be in NEITHER the read list nor the deferred list, so "every
  // source record is accounted for" could not be claimed for it.
  assert.ok(SOURCE_READS.some((r) => r.table === 'time_slots'));
  assert.ok(!DEFERRED_SOURCE_READS.some((d) => d.table === 'time_slots'));
  assert.ok(TARGET_READS.includes('timeSlots'));
});

test('the tables that were never reported are now counted, with a reason', () => {
  for (const table of ['refresh_tokens', 'result_batches', 'exam_result_documents']) {
    const d = DEFERRED_SOURCE_READS.find((x) => x.table === table);
    assert.ok(d, `${table} must appear in the deferred list`);
    assert.ok(d.reason && d.reason.length > 20, `${table} must say why it is out of scope`);
  }
});

test('refresh_tokens is deferred and NEVER read', () => {
  // Session credentials must never be copied into another system.
  assert.ok(!SOURCE_READS.some((r) => r.table === 'refresh_tokens'));
  const d = DEFERRED_SOURCE_READS.find((x) => x.table === 'refresh_tokens');
  assert.equal(d.collection, null, 'there is no target collection for it');
  assert.match(d.reason, /credential/i);
});

test('the four sync-infrastructure tables are EXCLUDED with a reason', () => {
  assert.equal(EXCLUDED_SOURCE_TABLES.length, 4);
  const names = EXCLUDED_SOURCE_TABLES.map((e) => e.table).sort();
  assert.deepEqual(names, ['cluster_nodes', 'merkle_roots', 'sync_config', 'sync_events']);
  for (const e of EXCLUDED_SOURCE_TABLES) {
    assert.ok(e.reason.length > 20, `${e.table} must say why it is excluded`);
  }
});

test('cluster_nodes states that it holds live infrastructure endpoints', () => {
  const e = EXCLUDED_SOURCE_TABLES.find((x) => x.table === 'cluster_nodes');
  assert.match(e.reason, /db_host/);
  assert.match(e.reason, /rmi_host/);
  assert.match(e.reason, /asserted/i);
});

test('the exclusion assertion passes when the target has none of them', () => {
  const res = assertExcludedTablesAbsent(['users', 'staff', 'courses', 'rooms']);
  assert.equal(res.ok, true);
  assert.deepEqual(res.violations, []);
});

test('the exclusion assertion FAILS when the target acquired an excluded collection', () => {
  const res = assertExcludedTablesAbsent(['users', 'clusterNodes']);
  assert.equal(res.ok, false, 'an excluded table present in the target must be caught');
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].table, 'cluster_nodes');
  assert.ok(res.violations[0].reason);
});

test('listSourceTables issues a catalog query and nothing else', async () => {
  // A fake read-only handle: the function must use select() and nothing else.
  const calls = [];
  const fake = {
    async select(sql) {
      calls.push(sql);
      return { rows: [{ table_name: 'users' }, { table_name: 'staff' }] };
    },
  };
  const tables = await listSourceTables(fake);
  assert.deepEqual(tables, ['users', 'staff']);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /information_schema\.tables/);
  assert.match(calls[0], /BASE TABLE/);
  assert.doesNotMatch(calls[0], /INSERT|UPDATE|DELETE|DROP/i);
});
