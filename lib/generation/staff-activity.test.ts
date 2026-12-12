// lib/generation/staff-activity.test.ts
//
// Pure, database-free tests for lib/generation/staff-activity.ts.
//
// Run with:
//   node --experimental-transform-types --test lib/generation/staff-activity.test.ts

import {
  resolveStaffActivity,
  resolveStaffActivityMap,
  type StaffActivityRecord,
  type TermWindow,
} from './staff-activity.ts';

let passes = 0;
let failures = 0;

function assert(cond: boolean, msg: string): void {
  if (cond) {
    passes++;
  } else {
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

// The live academic term in the clone: AY 2026, 2025-09-01 .. 2026-08-31.
const term: TermWindow = {
  academicYear: 2026,
  startDate: '2025-09-01',
  endDate: '2026-08-31',
};

function record(overrides: Partial<StaffActivityRecord> = {}): StaffActivityRecord {
  return {
    staffId: 'staff-1',
    staffName: 'Daw Test',
    joinedAt: '2024-01-01',
    leftDate: null,
    userId: 'user-1',
    userIsActive: true,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// SA1: active lecturer
// ---------------------------------------------------------------------------
{
  const result = resolveStaffActivity(record(), term);
  assertEqual(result.status, 'ACTIVE', 'SA1 joined before term is ACTIVE');
  assertEqual(result.active, true, 'SA1 active flag true');
}

// ---------------------------------------------------------------------------
// SA2: account disabled
// ---------------------------------------------------------------------------
{
  const result = resolveStaffActivity(record({ userIsActive: false }), term);
  assertEqual(result.status, 'ACCOUNT_DISABLED', 'SA2 disabled user is ACCOUNT_DISABLED');
  assertEqual(result.active, false, 'SA2 disabled user is not active');
}

// ---------------------------------------------------------------------------
// SA3: joined after the term ended
// ---------------------------------------------------------------------------
{
  const result = resolveStaffActivity(record({ joinedAt: '2027-01-10' }), term);
  assertEqual(result.status, 'NOT_YET_EMPLOYED', 'SA3 future join date is NOT_YET_EMPLOYED');
  assertEqual(result.active, false, 'SA3 future join date is not active');
}

// ---------------------------------------------------------------------------
// SA4: left before the term started
// ---------------------------------------------------------------------------
{
  const result = resolveStaffActivity(record({ leftDate: '2024-06-30' }), term);
  assertEqual(result.status, 'LEFT_BEFORE_TERM', 'SA4 left before term is LEFT_BEFORE_TERM');
  assertEqual(result.active, false, 'SA4 left before term is not active');
}

// ---------------------------------------------------------------------------
// SA5: missing joinedAt is NOT proof of activity
// ---------------------------------------------------------------------------
{
  const result = resolveStaffActivity(record({ joinedAt: null }), term);
  assertEqual(result.status, 'MISSING_JOINED_AT', 'SA5 missing joinedAt is MISSING_JOINED_AT');
  assertEqual(result.active, false, 'SA5 missing joinedAt is not active');
}

// ---------------------------------------------------------------------------
// SA6: malformed employment dates are blocking
// ---------------------------------------------------------------------------
{
  const result = resolveStaffActivity(record({ joinedAt: 'not-a-date' }), term);
  assertEqual(
    result.status,
    'INVALID_EMPLOYMENT_DATES',
    'SA6 malformed joinedAt is INVALID_EMPLOYMENT_DATES',
  );
  assertEqual(result.active, false, 'SA6 malformed joinedAt is not active');
}

// ---------------------------------------------------------------------------
// SA7: still employed during the term (leftDate inside the term)
// ---------------------------------------------------------------------------
{
  const result = resolveStaffActivity(record({ leftDate: '2026-02-01' }), term);
  assertEqual(result.status, 'ACTIVE', 'SA7 leftDate inside term still counts as active');
}

// ---------------------------------------------------------------------------
// SA8: joined exactly on term end boundary
// ---------------------------------------------------------------------------
{
  const result = resolveStaffActivity(record({ joinedAt: '2026-08-31' }), term);
  assertEqual(result.status, 'ACTIVE', 'SA8 joined on term end date is active');
}

// ---------------------------------------------------------------------------
// SA9: map resolution preserves every staff row
// ---------------------------------------------------------------------------
{
  const map = resolveStaffActivityMap(
    [
      record({ staffId: 's-ok' }),
      record({ staffId: 's-off', userIsActive: false }),
      record({ staffId: 's-new', joinedAt: '2028-01-01' }),
    ],
    term,
  );
  assertEqual(map.size, 3, 'SA9 resolves every staff row');
  assertEqual(map.get('s-ok')?.active, true, 'SA9 active row');
  assertEqual(map.get('s-off')?.active, false, 'SA9 disabled row');
  assertEqual(map.get('s-new')?.active, false, 'SA9 future row');
}

console.log(`staff-activity: ${passes} passed, ${failures} failed`);
if (failures > 0) process.exitCode = 1;
