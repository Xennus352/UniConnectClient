// lib/generation/lifecycle.test.ts
//
// Pure, database-free tests for lib/generation/lifecycle.ts and
// lib/generation/persistence.ts. No MongoDB/PostgreSQL connection, no routes,
// no mutations. Safe to run with `node --experimental-strip-types`.

import {
  validateTransition,
  canClaim,
  claimContract,
  promotionContract,
  failureContract,
  publishContract,
} from './lifecycle.ts';
import {
  validateAttemptWrite,
  isActiveSchedule,
  activeSchedulesFilter,
  newAttempt,
  assertNotForbidden,
  FORBIDDEN_PATTERNS,
} from './persistence.ts';
import type { GenerationStatus } from '@/components/shared/api';
import type { AttemptScopedScheduleRow } from './persistence.ts';

// ---------------------------------------------------------------------------
// Mini test runner
// ---------------------------------------------------------------------------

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
  assert(JSON.stringify(actual) === JSON.stringify(expected), `${msg} (actual=${JSON.stringify(actual)}, expected=${JSON.stringify(expected)})`);
}

function report(): void {
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
}

// ---------------------------------------------------------------------------
// State machine transitions
// ---------------------------------------------------------------------------

{
  // Legal transitions
  assertEqual(validateTransition('PENDING', 'GENERATING'), null, 'PENDING → GENERATING legal');
  assertEqual(validateTransition('GENERATING', 'COMPLETED'), null, 'GENERATING → COMPLETED legal');
  assertEqual(validateTransition('GENERATING', 'FAILED'), null, 'GENERATING → FAILED legal');
  assertEqual(validateTransition('COMPLETED', 'PUBLISHED'), null, 'COMPLETED → PUBLISHED legal');
  assertEqual(validateTransition('FAILED', 'PENDING'), null, 'FAILED → PENDING legal (regeneration)');

  // Illegal transitions
  assertEqual(validateTransition('PENDING', 'COMPLETED'), 'Illegal transition PENDING → COMPLETED', 'PENDING → COMPLETED illegal');
  assertEqual(validateTransition('PENDING', 'PUBLISHED'), 'Illegal transition PENDING → PUBLISHED', 'PENDING → PUBLISHED illegal');
  assertEqual(validateTransition('COMPLETED', 'GENERATING'), 'Illegal transition COMPLETED → GENERATING', 'COMPLETED → GENERATING illegal');
  assertEqual(validateTransition('PUBLISHED', 'GENERATING'), 'Illegal transition PUBLISHED → GENERATING', 'PUBLISHED → GENERATING illegal (terminal)');
  assertEqual(validateTransition('PUBLISHED', 'FAILED'), 'Illegal transition PUBLISHED → FAILED', 'PUBLISHED → FAILED illegal');
  assertEqual(validateTransition('PUBLISHED', 'COMPLETED'), 'Illegal transition PUBLISHED → COMPLETED', 'PUBLISHED → COMPLETED illegal');
  assertEqual(validateTransition('UNKNOWN' as GenerationStatus, 'GENERATING'), 'Unknown status: UNKNOWN', 'unknown status rejected');
}

// ---------------------------------------------------------------------------
// Claim eligibility
// ---------------------------------------------------------------------------

{
  assert(canClaim('PENDING'), 'PENDING claimable');
  assert(canClaim('FAILED'), 'FAILED claimable');
  assert(!canClaim('GENERATING'), 'GENERATING not claimable');
  assert(!canClaim('COMPLETED'), 'COMPLETED not claimable');
  assert(!canClaim('PUBLISHED'), 'PUBLISHED not claimable');

  const c1 = claimContract('PENDING');
  assert(c1.claimable === true, 'claimContract(PENDING) claimable');

  const c2 = claimContract('GENERATING');
  assert(c2.claimable === false, 'claimContract(GENERATING) not claimable');
  assert(c2.message.includes('Cannot claim'), 'claimContract message explains why');
}

// ---------------------------------------------------------------------------
// Promotion contract
// ---------------------------------------------------------------------------

{
  assertEqual(promotionContract('GENERATING'), { promoted: true }, 'promotionContract(GENERATING)');
  assertEqual(promotionContract('COMPLETED'), { promoted: false }, 'promotionContract(COMPLETED) no-op');
  assertEqual(promotionContract('FAILED'), { promoted: false }, 'promotionContract(FAILED) no-op');
  assertEqual(promotionContract('PENDING'), { message: 'Cannot promote from PENDING; expected GENERATING' }, 'promotionContract(PENDING) error');
}

// ---------------------------------------------------------------------------
// Failure contract
// ---------------------------------------------------------------------------

{
  assertEqual(failureContract('GENERATING'), { marked: true }, 'failureContract(GENERATING)');
  assertEqual(failureContract('FAILED'), { marked: false }, 'failureContract(FAILED) no-op');
  assertEqual(failureContract('COMPLETED'), { message: 'Cannot fail from COMPLETED; expected GENERATING' }, 'failureContract(COMPLETED) error');
}

// ---------------------------------------------------------------------------
// Publish contract
// ---------------------------------------------------------------------------

{
  assertEqual(publishContract('COMPLETED'), { published: true }, 'publishContract(COMPLETED)');
  assertEqual(publishContract('PUBLISHED'), { published: false }, 'publishContract(PUBLISHED) no-op');
  assertEqual(publishContract('PENDING'), { message: 'Cannot publish from PENDING; expected COMPLETED' }, 'publishContract(PENDING) error');
  assertEqual(publishContract('FAILED'), { message: 'Cannot publish from FAILED; expected COMPLETED' }, 'publishContract(FAILED) error');
}

// ---------------------------------------------------------------------------
// Attempt-scoped persistence
// ---------------------------------------------------------------------------

{
  assertEqual(validateAttemptWrite({ generationId: 'g1', generationAttemptId: 'a1' }), null, 'valid attempt write ok');
  assertEqual(validateAttemptWrite({ generationId: '', generationAttemptId: 'a1' }), 'generationId is required', 'missing generationId');
  assertEqual(validateAttemptWrite({ generationId: 'g1', generationAttemptId: '' }), 'generationAttemptId is required', 'missing generationAttemptId');

  const attempt = newAttempt('gen-123');
  assert(typeof attempt.attemptId === 'string' && attempt.attemptId.length > 0, 'attemptId is a non-empty string');
  assert(attempt.generationId === 'gen-123', 'generationId set');
  assert(attempt.startedAt instanceof Date, 'startedAt is a Date');

  // Two attempts must have different IDs
  const attempt2 = newAttempt('gen-123');
  assert(attempt.attemptId !== attempt2.attemptId, 'attempt IDs are unique');

  // Active-read rule
  const row = { generationAttemptId: 'attempt-a' } as AttemptScopedScheduleRow;
  assert(isActiveSchedule(row, 'attempt-a'), 'active when attempt matches');
  assert(!isActiveSchedule(row, 'attempt-b'), 'inactive when attempt differs');
  assert(!isActiveSchedule(row, null), 'inactive when no current attempt');
  assert(!isActiveSchedule(row, undefined), 'inactive when attempt undefined');

  // Active-schedules filter
  const f1 = activeSchedulesFilter('gen-1', 'attempt-a');
  assertEqual(f1, { generationId: 'gen-1', generationAttemptId: 'attempt-a' }, 'filter includes both IDs');
  const f2 = activeSchedulesFilter('gen-1', null);
  assertEqual(f2, { _id: null }, 'filter matches nothing when no attempt');

  // Forbidden patterns
  assertNotForbidden('insertMany with generationAttemptId'); // should not throw

  let threw = false;
  try {
    assertNotForbidden('deleteMany({ generationId }) before solve validation');
  } catch {
    threw = true;
  }
  assert(threw, 'assertNotForbidden throws on deleteMany generationId');
}

// ---------------------------------------------------------------------------
// Forbidden patterns constant
// ---------------------------------------------------------------------------

{
  assert(Array.isArray(FORBIDDEN_PATTERNS), 'FORBIDDEN_PATTERNS is an array');
  assert(FORBIDDEN_PATTERNS.length >= 4, 'FORBIDDEN_PATTERNS has entries');
  assert(FORBIDDEN_PATTERNS.includes('deleteMany({ generationId }) before solve validation'), 'covers delete-before-validate');
  assert(FORBIDDEN_PATTERNS.includes('insertMany without generationAttemptId'), 'covers insert without attempt scope');
}

report();
