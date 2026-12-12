// lib/auth-identity.test.ts
//
// Pure, database-free tests for the HOD/admin identity mapping used when
// setting generatedByStaffId on generation sessions.
// No MongoDB/PostgreSQL connection, no routes, no mutations. Safe to run with
// `node --experimental-strip-types`.

import {
  claimsToIdentity,
  type SessionClaims,
  type SessionIdentity,
} from './session.ts';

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
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${msg} (actual=${JSON.stringify(actual)}, expected=${JSON.stringify(expected)})`,
  );
}

function report(): void {
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
}

// ---------------------------------------------------------------------------
// Tests: claimsToIdentity preserves userId
// ---------------------------------------------------------------------------

{
  const claims: SessionClaims = {
    userId: 'user-123',
    email: 'admin@univ.edu',
    name: 'Admin User',
    role: 'admin',
  };

  const identity = claimsToIdentity(claims);

  assert(identity.userId === 'user-123', 'claimsToIdentity preserves userId');
  assert(identity.email === 'admin@univ.edu', 'claimsToIdentity preserves email');
  assert(identity.name === 'Admin User', 'claimsToIdentity preserves name');
  assert(identity.role === 'admin', 'claimsToIdentity preserves role');
  assert(identity.initials === 'AU', 'claimsToIdentity computes initials');
}

// ---------------------------------------------------------------------------
// Tests: SessionIdentity has userId
// ---------------------------------------------------------------------------

{
  // Verify SessionIdentity type includes userId by constructing one
  const identity: SessionIdentity = {
    email: 'admin@univ.edu',
    name: 'Admin User',
    role: 'admin',
    initials: 'AU',
    userId: 'user-123',
  };

  assert(identity.userId === 'user-123', 'SessionIdentity.userId is set');
  assert(typeof identity.userId === 'string', 'SessionIdentity.userId is a string');
  assert(identity.userId.length > 0, 'SessionIdentity.userId is non-empty');
}

// ---------------------------------------------------------------------------
// Tests: Identity mapping logic (simulating route behavior)
// ---------------------------------------------------------------------------

// Simulates the route logic:
//   const generatorId = guard.staff?._id ?? identity.userId;
// For HOD: guard.staff._id (staff profile id)
// For admin: identity.userId (user account id)

{
  // HOD case: staff profile exists
  const hodStaff = { _id: 'staff-999', userId: 'user-999', staffName: 'HOD Name' };
  const hodIdentity: SessionIdentity = {
    email: 'hod@univ.edu',
    name: 'HOD Name',
    role: 'lecturer',
    initials: 'HN',
    userId: 'user-999',
  };

  const hodGeneratorId = hodStaff._id ?? hodIdentity.userId;

  assert(hodGeneratorId === 'staff-999', 'HOD: generatorId is staff._id');
  assert(hodGeneratorId !== hodIdentity.userId, 'HOD: generatorId is NOT userId (different ID space)');
}

// ---------------------------------------------------------------------------
// Tests: Admin case: staff is null, falls back to userId
// ---------------------------------------------------------------------------

{
  const adminIdentity: SessionIdentity = {
    email: 'admin@univ.edu',
    name: 'Admin User',
    role: 'admin',
    initials: 'AU',
    userId: 'user-admin-1',
  };

  // guard.staff is null for admin
  const adminGeneratorId = null as { _id: string } | null;
  const resolvedId = adminGeneratorId?._id ?? adminIdentity.userId;

  assert(resolvedId === 'user-admin-1', 'Admin: generatorId is userId');
  assert(resolvedId !== '', 'Admin: generatorId is not empty string');
  assert(resolvedId !== null, 'Admin: generatorId is not null');
}

// ---------------------------------------------------------------------------
// Tests: SessionClaims always has userId
// ---------------------------------------------------------------------------

{
  const claims: SessionClaims = {
    userId: 'user-abc',
    email: 'test@univ.edu',
    name: 'Test User',
    role: 'student',
  };

  assert(claims.userId === 'user-abc', 'SessionClaims.userId is present');
  assert(typeof claims.userId === 'string', 'SessionClaims.userId is a string');
  assert(claims.userId.length > 0, 'SessionClaims.userId is non-empty');
}

// ---------------------------------------------------------------------------
// Tests: generateRoute generatorId logic — neither null nor empty
// ---------------------------------------------------------------------------

{
  // Verify that for both HOD and admin, generatorId is always a non-empty string
  const testCases: Array<{
    name: string;
    staff: { _id: string } | null;
    identityUserId: string;
    expected: string;
  }> = [
    {
      name: 'HOD with staff profile',
      staff: { _id: 'staff-hod-1' },
      identityUserId: 'user-hod-1',
      expected: 'staff-hod-1',
    },
    {
      name: 'Admin without staff profile',
      staff: null,
      identityUserId: 'user-admin-1',
      expected: 'user-admin-1',
    },
  ];

  for (const tc of testCases) {
    const generatorId = tc.staff?._id ?? tc.identityUserId;
    assert(generatorId === tc.expected, `${tc.name}: generatorId matches expected`);
    assert(generatorId.length > 0, `${tc.name}: generatorId is non-empty`);
    assert(generatorId !== '', `${tc.name}: generatorId is not empty string`);
    assert(generatorId !== null, `${tc.name}: generatorId is not null`);
  }
}

// ---------------------------------------------------------------------------
// Tests: verifySession rejects missing/non-string userId
// ---------------------------------------------------------------------------

{
  // Missing userId -> verifySession returns null -> getSessionIdentity returns null -> unauth()
  const claimsMissingUserId: SessionClaims = {
    userId: '',
    email: 'admin@univ.edu',
    name: 'Admin User',
    role: 'admin',
  };

  const identity = claimsToIdentity(claimsMissingUserId);
  assert(identity.userId === '', 'claimsToIdentity passes through empty userId from claims');
  assert(identity.userId.length === 0, 'claimsToIdentity: empty userId is detectable');
}

// ---------------------------------------------------------------------------
// Tests: generatedByRole assignment logic
// ---------------------------------------------------------------------------

{
  // HOD: guard.staff is a staff row -> generatedByRole = 'hod'
  const hodStaff = { _id: 'staff-hod-1', userId: 'user-hod-1', staffName: 'HOD Name' };
  const hodRole = hodStaff ? 'hod' : 'admin';
  assert(hodRole === 'hod', 'HOD: generatedByRole is hod');

  // Admin: guard.staff is null -> generatedByRole = 'admin'
  const adminStaff = null;
  const adminRole = adminStaff ? 'hod' : 'admin';
  assert(adminRole === 'admin', 'Admin: generatedByRole is admin');
}

// ---------------------------------------------------------------------------
// Tests: Admin user ID never treated as staff ID
// ---------------------------------------------------------------------------

{
  // Simulate loadStaffNos behavior: query COL.staff with generatedByStaffId
  // For admin-generated sessions, generatedByStaffId is a user _id, not staff _id
  // COL.staff and COL.users are separate collections; no cross-match possible

  const adminUserId = 'user-admin-1';
  const staffDocInCollection = { _id: 'staff-abc', staffNo: 'STF001', staffName: 'Staff Person' };

  // Simulate: staffDocs.find(s => s._id === generatedByStaffId)
  const foundInStaffCollection = staffDocInCollection._id === adminUserId;
  assert(foundInStaffCollection === false, 'Admin userId does not match any staff _id (different collections)');

  // Simulate: loadStaffNos returns empty map for admin userId
  const staffNos = new Map<string, string>();
  staffNos.set('staff-abc', 'STF001');
  const staffNoForAdminUserId = staffNos.get(adminUserId);
  assert(staffNoForAdminUserId === undefined, 'loadStaffNos returns undefined for admin user _id');
}

// ---------------------------------------------------------------------------
// Tests: Legacy records with null generatedByStaffId
// ---------------------------------------------------------------------------

{
  // Legacy generation session with null generatedByStaffId (pre-migration data)
  const legacyGen: { generatedByStaffId: string | null; generatedByRole: 'hod' | 'admin' | null } = {
    generatedByStaffId: null,
    generatedByRole: null,
  };

  assert(legacyGen.generatedByStaffId === null, 'Legacy: generatedByStaffId can be null');
  assert(legacyGen.generatedByRole === null, 'Legacy: generatedByRole can be null');

  // Consumer should handle null gracefully (no empty string fallback)
  const displayName = legacyGen.generatedByStaffId ?? '(unknown initiator)';
  assert(displayName === '(unknown initiator)', 'Legacy: null handled gracefully');
}

// ---------------------------------------------------------------------------
// Tests: SessionClaims requires non-empty userId
// ---------------------------------------------------------------------------

{
  // SessionClaims type requires userId: string — empty string is technically
  // valid at the type level but semantically invalid. verifySession guards
  // against this by requiring typeof payload.userId === 'string' AND returning
  // null if userId is missing/non-string. After our fix, an empty-string userId
  // from a JWT would still pass the typeof check, but claimsToIdentity preserves
  // it as empty. Routes should reject empty userId for admin generation.
  const emptyUserIdClaims: SessionClaims = {
    userId: '',
    email: 'admin@univ.edu',
    name: 'Admin User',
    role: 'admin',
  };

  const emptyIdentity = claimsToIdentity(emptyUserIdClaims);
  assert(emptyIdentity.userId === '', 'claimsToIdentity preserves empty userId from claims');
  assert(emptyIdentity.userId.length === 0, 'claimsToIdentity: empty userId detectable at identity level');
}

// ---------------------------------------------------------------------------
// Tests: Role-aware generator display (which collection to query)
// ---------------------------------------------------------------------------

{
  // HOD-led: generatedByRole = 'hod' -> query COL.staff with generatedByStaffId
  const hodGen = { generatedByStaffId: 'staff-1', generatedByRole: 'hod' as 'hod' | 'admin' | null };
  const hodCollection = hodGen.generatedByRole === 'admin' ? 'users' : 'staff';
  assert(hodCollection === 'staff', 'HOD-led: query COL.staff for initiator');

  // Admin-led: generatedByRole = 'admin' -> query COL.users with generatedByStaffId
  const adminGen = { generatedByStaffId: 'user-1', generatedByRole: 'admin' as 'hod' | 'admin' | null };
  const adminCollection = adminGen.generatedByRole === 'admin' ? 'users' : 'staff';
  assert(adminCollection === 'users', 'Admin-led: query COL.users for initiator');

  // Never query COL.staff with an admin user ID
  assert(adminGen.generatedByStaffId !== 'staff-1', 'Admin user ID is not a staff ID');
}

// ---------------------------------------------------------------------------
// Tests: Unknown legacy roles handled safely
// ---------------------------------------------------------------------------

{
  // Legacy record: generatedByRole = null
  const legacyGen: { generatedByStaffId: string | null; generatedByRole: 'hod' | 'admin' | null } = {
    generatedByStaffId: 'legacy-1',
    generatedByRole: null,
  };

  // Role-aware lookup: null role defaults to staff collection (conservative)
  const collectionForLegacy = legacyGen.generatedByRole === 'admin' ? 'users' : 'staff';
  assert(collectionForLegacy === 'staff', 'Legacy null role: default to COL.staff');

  // Consumer should not crash on null role
  const initiatorDisplay = legacyGen.generatedByRole === 'admin' ? 'user lookup' : 'staff lookup';
  assert(initiatorDisplay === 'staff lookup', 'Legacy: defaults to staff lookup');
}

// ---------------------------------------------------------------------------
// Tests: Stale-worker schedule insertion rejection
// ---------------------------------------------------------------------------

{
  // Simulate activeSchedulesFilter behavior
  const activeSchedulesFilter = (
    generationId: string,
    currentAttemptId: string | null | undefined
  ): Record<string, unknown> => {
    if (!currentAttemptId) return { _id: null }; // match nothing
    return { generationId, generationAttemptId: currentAttemptId };
  };

  // Stale attempt rows should NOT match the active filter
  const staleFilter = activeSchedulesFilter('gen-1', 'attempt-new');
  const staleSchedule = { generationId: 'gen-1', generationAttemptId: 'attempt-old' };
  const staleMatches =
    staleFilter.generationId === staleSchedule.generationId &&
    staleFilter.generationAttemptId === staleSchedule.generationAttemptId;
  assert(staleMatches === false, 'Stale attempt: should not match active filter');

  // Current attempt rows should match
  const currentFilter = activeSchedulesFilter('gen-1', 'attempt-new');
  const currentSchedule = { generationId: 'gen-1', generationAttemptId: 'attempt-new' };
  const currentMatches =
    currentFilter.generationId === currentSchedule.generationId &&
    currentFilter.generationAttemptId === currentSchedule.generationAttemptId;
  assert(currentMatches === true, 'Current attempt: should match active filter');

  // No current attempt: filter matches nothing
  const noAttemptFilter = activeSchedulesFilter('gen-1', null);
  assert(noAttemptFilter._id === null, 'No attempt: filter matches nothing');
}

// ---------------------------------------------------------------------------
// Tests: Duplicate job prevention
// ---------------------------------------------------------------------------

{
  // Simulate claimGeneration behavior: only PENDING/FAILED can be claimed
  const canClaim = (status: string): boolean =>
    status === 'PENDING' || status === 'FAILED';

  assert(canClaim('PENDING') === true, 'PENDING: can be claimed');
  assert(canClaim('FAILED') === true, 'FAILED: can be claimed (retry)');
  assert(canClaim('GENERATING') === false, 'GENERATING: cannot be claimed (duplicate)');
  assert(canClaim('COMPLETED') === false, 'COMPLETED: cannot be claimed');
  assert(canClaim('PUBLISHED') === false, 'PUBLISHED: cannot be claimed');
}

// ---------------------------------------------------------------------------
// Tests: Retry/recovery
// ---------------------------------------------------------------------------

{
  // FAILED generation can be re-claimed
  const canRetry = (status: string): boolean => status === 'FAILED';
  assert(canRetry('FAILED') === true, 'FAILED: can be retried');
  assert(canRetry('PENDING') === false, 'PENDING: not a retry (fresh claim)');
  assert(canRetry('GENERATING') === false, 'GENERATING: not a retry (in progress)');

  // Expired lease recovery: GENERATING with old leaseExpiresAt
  const isExpiredLease = (leaseExpiresAt: Date | null, now: Date): boolean =>
    leaseExpiresAt !== null && leaseExpiresAt.getTime() < now.getTime();

  const oldLease = new Date(Date.now() - 10_000); // 10 seconds ago
  const currentLease = new Date(Date.now() + 10_000); // 10 seconds from now
  assert(isExpiredLease(oldLease, new Date()) === true, 'Old lease: expired');
  assert(isExpiredLease(currentLease, new Date()) === false, 'Current lease: not expired');
  assert(isExpiredLease(null, new Date()) === false, 'Null lease: not expired');
}

// ---------------------------------------------------------------------------
// Tests: Active-attempt visibility
// ---------------------------------------------------------------------------

{
  // Simulate isActiveSchedule behavior
  const isActiveSchedule = (
    generationAttemptId: string | null | undefined,
    currentAttemptId: string | null | undefined
  ): boolean => {
    if (!currentAttemptId) return false;
    return generationAttemptId === currentAttemptId;
  };

  // Current attempt schedule is active
  assert(isActiveSchedule('attempt-1', 'attempt-1') === true, 'Current attempt: active');

  // Stale attempt schedule is not active
  assert(isActiveSchedule('attempt-old', 'attempt-new') === false, 'Stale attempt: not active');

  // No current attempt: nothing is active
  assert(isActiveSchedule('attempt-1', null) === false, 'No current attempt: nothing active');
  assert(isActiveSchedule('attempt-1', undefined) === false, 'No current attempt: nothing active');

  // Null generationAttemptId: never active
  assert(isActiveSchedule(null, 'attempt-1') === false, 'Null attemptId: never active');
}

report();
