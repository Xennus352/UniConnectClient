// lib/generation/event-query.test.ts
//
// Pure, database-free tests for the events API query builder.
// Run with:
//   node --experimental-transform-types lib/generation/event-query.test.ts

import { buildEventsQuery, EVENT_MAX_LIMIT } from './event-query.ts';

let passes = 0;
let failures = 0;

function assert(cond: boolean, msg: string): void {
  if (cond) passes++;
  else {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
}

function assertEqual(actual: unknown, expected: unknown, msg: string): void {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${msg} (actual=${JSON.stringify(actual)}, expected=${JSON.stringify(expected)})`,
  );
}

// Default (absent): no sequence filter at all.
{
  const r = buildEventsQuery({ generationId: 'g', sinceSequenceNumber: null, limit: null });
  assert(r.ok, 'absent sinceSequenceNumber succeeds');
  if (r.ok) {
    assertEqual(r.query, { generationId: 'g' }, 'absent filter returns all generation events (no sequence condition)');
    assertEqual(r.sort, [['sequence', 1], ['createdAt', 1], ['_id', 1]], 'deterministic ordering');
  }
}

// sinceSequenceNumber=0 returns every event with sequence > 0.
{
  const r = buildEventsQuery({ generationId: 'g', sinceSequenceNumber: '0', limit: null });
  assert(r.ok, 'since=0 succeeds');
  if (r.ok) assertEqual(r.query, { generationId: 'g', sequence: { $gt: 0 } }, 'since=0 selects all persisted events');
}

// sinceSequenceNumber=N returns only events after N (pagination cursor).
{
  const r = buildEventsQuery({ generationId: 'g', sinceSequenceNumber: '2', limit: null });
  assert(r.ok, 'since=2 succeeds');
  if (r.ok) assertEqual(r.query, { generationId: 'g', sequence: { $gt: 2 } }, 'cursor returns strictly later events');
}

// Whitespace-padded value is accepted (defensive).
{
  const r = buildEventsQuery({ generationId: 'g', sinceSequenceNumber: ' 3 ', limit: null });
  assert(r.ok, 'padded since value accepted');
  if (r.ok) assertEqual(r.query, { generationId: 'g', sequence: { $gt: 3 } }, 'padded since parsed');
}

// Invalid inputs are rejected with 400.
for (const bad of ['', 'abc', '-1', '1.5', 'NaN', 'Infinity']) {
  const r = buildEventsQuery({ generationId: 'g', sinceSequenceNumber: bad, limit: null });
  assert(!r.ok, `sinceSequenceNumber='${bad}' rejected`);
}

// A sequence very far out is accepted (no crash, bounded by integer range).
{
  const r = buildEventsQuery({ generationId: 'g', sinceSequenceNumber: '9007199254740991', limit: null });
  assert(r.ok, 'MAX_SAFE_INTEGER accepted');
}

// Limit handling.
{
  const r = buildEventsQuery({ generationId: 'g', sinceSequenceNumber: null, limit: '2' });
  assert(r.ok, 'limit=2 accepted');
  if (r.ok) assertEqual(r.limit, 2, 'limit passed through');
}
{
  const r = buildEventsQuery({ generationId: 'g', sinceSequenceNumber: null, limit: '999999' });
  assert(r.ok, 'oversized limit accepted but capped');
  if (r.ok) assertEqual(r.limit, EVENT_MAX_LIMIT, 'limit capped at EVENT_MAX_LIMIT');
}
for (const bad of ['', '0', '-5', 'abc', '1.5']) {
  const r = buildEventsQuery({ generationId: 'g', sinceSequenceNumber: null, limit: bad });
  assert(!r.ok, `limit='${bad}' rejected`);
}

// Pagination simulation: two pages over synthetic ordered events do not skip or duplicate.
{
  const events = [1, 2, 3, 4, 5].map((sequence) => ({ sequence }));
  const pageSize = 2;
  const collected: number[] = [];
  let cursor = -1;
  for (;;) {
    const remaining = events.filter((e) => e.sequence > cursor);
    const page = remaining.slice(0, pageSize);
    for (const e of page) collected.push(e.sequence);
    if (page.length === 0) break;
    cursor = page[page.length - 1].sequence;
    if (page.length < pageSize) break;
  }
  assertEqual(collected, [1, 2, 3, 4, 5], 'pagination over sinceSequenceNumber collects every event exactly once');
}

console.log(`\n${passes} passed, ${failures} failed`);
process.exitCode = failures === 0 ? 0 : 1;
