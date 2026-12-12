// lib/lobby.test.ts
//
// Pure, database-free tests for lib/lobby.ts.
// Tests the HOD vs Admin lobby generation distinction and validation logic.
// No MongoDB/PostgreSQL connection, no routes, no mutations.
// Safe to run with `node --experimental-strip-types`.

import {
  validateGenerateLobby,
  validateJoinLobby,
  validateInviteLobby,
  validateCancelLobby,
  validateCreateLobby,
  createLobbyDoc,
  createMemberDoc,
  isAdmin,
  isHodLecturer,
  isValidationError,
  ACTIVE_LOBBY_STATUSES,
  type TimetableLobbyDoc,
  type TimetableLobbyMemberDoc,
} from './lobby.ts';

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
// Fixtures
// ---------------------------------------------------------------------------

const now = new Date().toISOString();

function makeIdentity(role: string, email: string): { userId: string; role: string; email: string; name: string; initials: string } {
  return { userId: `user-${email}`, role, email, name: email.split('@')[0], initials: '??' };
}

function makeLobby(overrides: Partial<TimetableLobbyDoc> = {}): TimetableLobbyDoc {
  return {
    _id: 'lobby-1',
    termId: 'term-1',
    leaderStaffId: 'staff-hod-1',
    initiatedByStaffId: 'staff-hod-1',
    initiatedByRole: 'hod',
    status: 'OPEN',
    generationId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeMember(staffId: string, joinedAt: Date | string | null = null): TimetableLobbyMemberDoc {
  return {
    _id: `member-${staffId}`,
    lobbyId: 'lobby-1',
    staffId,
    invitedAt: now,
    joinedAt,
  };
}

// ---------------------------------------------------------------------------
// Tests: validateGenerateLobby — the core HOD vs Admin distinction
// ---------------------------------------------------------------------------

{
  // HOD-led: all invited HODs have joined → allowed
  const lobby = makeLobby({ initiatedByRole: 'hod' });
  const members = [makeMember('staff-hod-1', now), makeMember('staff-hod-2', now)];
  const result = validateGenerateLobby(lobby, members, 'staff-hod-1', false);
  assert(result.ok === true, 'HOD-led: all joined → generate allowed');

  // HOD-led: one invited HOD has NOT joined → blocked
  const lobby2 = makeLobby({ initiatedByRole: 'hod' });
  const members2 = [makeMember('staff-hod-1', now), makeMember('staff-hod-2', null)];
  const result2 = validateGenerateLobby(lobby2, members2, 'staff-hod-1', false);
  assert(result2.ok === false, 'HOD-led: unjoined member → generate blocked');
  if (isValidationError(result2)) {
    assert(result2.message.includes('waiting'), 'HOD-led: error mentions waiting');
  }

  // Admin-led: zero joined HODs → allowed (bypasses readiness)
  const lobby3 = makeLobby({ initiatedByRole: 'admin', leaderStaffId: null });
  const members3: TimetableLobbyMemberDoc[] = []; // no one joined
  const result3 = validateGenerateLobby(lobby3, members3, null, true);
  assert(result3.ok === true, 'Admin-led: zero joined HODs → generate allowed');

  // Admin-led: invited HODs who have not joined → allowed (bypasses readiness)
  const lobby4 = makeLobby({ initiatedByRole: 'admin', leaderStaffId: null });
  const members4 = [makeMember('staff-hod-2', null), makeMember('staff-hod-3', null)];
  const result4 = validateGenerateLobby(lobby4, members4, null, true);
  assert(result4.ok === true, 'Admin-led: invited unjoined HODs → generate allowed');

  // HOD-led: non-leader tries to generate → blocked
  const lobby5 = makeLobby({ initiatedByRole: 'hod' });
  const members5 = [makeMember('staff-hod-1', now), makeMember('staff-hod-2', now)];
  const result5 = validateGenerateLobby(lobby5, members5, 'staff-hod-3', false);
  assert(result5.ok === false, 'HOD-led: non-leader → generate blocked');

  // Non-admin caller with null leader → blocked (only admin can have null leader)
  const lobby6 = makeLobby({ initiatedByRole: 'admin', leaderStaffId: null });
  const members6: TimetableLobbyMemberDoc[] = [];
  const result6 = validateGenerateLobby(lobby6, members6, 'staff-hod-1', false);
  assert(result6.ok === false, 'Non-admin with null leader → generate blocked');
  if (isValidationError(result6)) {
    assert(result6.message.includes('leader'), 'Error mentions leader');
  }
}

// ---------------------------------------------------------------------------
// Tests: validateJoinLobby
// ---------------------------------------------------------------------------

{
  const lobby = makeLobby();

  // Invited but not joined → allowed
  const members = [makeMember('staff-hod-2', null)];
  const result = validateJoinLobby(lobby, members, 'staff-hod-2');
  assert(result.ok === true, 'Join: invited not joined → allowed');

  // Not invited → blocked
  const result2 = validateJoinLobby(lobby, members, 'staff-hod-99');
  assert(result2.ok === false, 'Join: not invited → blocked');
  if (isValidationError(result2)) assert(result2.message.includes('invited'), 'Join: error mentions invited');

  // Already joined → blocked
  const members3 = [makeMember('staff-hod-2', now)];
  const result3 = validateJoinLobby(lobby, members3, 'staff-hod-2');
  assert(result3.ok === false, 'Join: already joined → blocked');

  // Lobby not open → blocked
  const closedLobby = makeLobby({ status: 'CANCELLED' });
  const result4 = validateJoinLobby(closedLobby, members, 'staff-hod-2');
  assert(result4.ok === false, 'Join: closed lobby → blocked');
}

// ---------------------------------------------------------------------------
// Tests: validateInviteLobby
// ---------------------------------------------------------------------------

{
  const lobby = makeLobby();
  const members = [makeMember('staff-hod-2', null)];

  // Leader invites → allowed
  const result = validateInviteLobby(lobby, members, 'staff-hod-1', 'staff-hod-3');
  assert(result.ok === true, 'Invite: leader invites → allowed');

  // Non-leader invites → blocked
  const result2 = validateInviteLobby(lobby, members, 'staff-hod-2', 'staff-hod-3');
  assert(result2.ok === false, 'Invite: non-leader → blocked');

  // Already invited → blocked
  const result3 = validateInviteLobby(lobby, members, 'staff-hod-1', 'staff-hod-2');
  assert(result3.ok === false, 'Invite: already invited → blocked');
  if (isValidationError(result3)) assert(result3.message.includes('already'), 'Invite: error mentions already');

  // Lobby not open → blocked
  const closedLobby = makeLobby({ status: 'CANCELLED' });
  const result4 = validateInviteLobby(closedLobby, members, 'staff-hod-1', 'staff-hod-3');
  assert(result4.ok === false, 'Invite: closed lobby → blocked');
}

// ---------------------------------------------------------------------------
// Tests: validateCancelLobby
// ---------------------------------------------------------------------------

{
  const lobby = makeLobby();

  // Leader cancels → allowed
  const result = validateCancelLobby(lobby, 'staff-hod-1', false);
  assert(result.ok === true, 'Cancel: leader cancels → allowed');

  // Non-leader cancels → blocked
  const result2 = validateCancelLobby(lobby, 'staff-hod-2', false);
  assert(result2.ok === false, 'Cancel: non-leader → blocked');

  // Lobby not active → blocked
  const closedLobby = makeLobby({ status: 'CANCELLED' });
  const result3 = validateCancelLobby(closedLobby, 'staff-hod-1', false);
  assert(result3.ok === false, 'Cancel: closed lobby → blocked');
}

// ---------------------------------------------------------------------------
// Tests: validateCreateLobby
// ---------------------------------------------------------------------------

{
  // HOD with staff ID → allowed
  const result = validateCreateLobby(makeIdentity('lecturer', 'hod@univ.edu'), 'staff-hod-1', false, { termId: 'term-1' });
  assert(result.ok === true, 'Create: HOD with staff → allowed');

  // Non-HOD without staff → blocked
  const result2 = validateCreateLobby(makeIdentity('student', 'student@univ.edu'), null, false, { termId: 'term-1' });
  assert(result2.ok === false, 'Create: non-HOD no staff → blocked');

  // Admin without staff → allowed
  const result3 = validateCreateLobby(makeIdentity('admin', 'admin@univ.edu'), null, true, { termId: 'term-1' });
  assert(result3.ok === true, 'Create: admin without staff → allowed');

  // Invalid termId → error
  const result4 = validateCreateLobby(makeIdentity('lecturer', 'hod@univ.edu'), 'staff-hod-1', false, { termId: 123 });
  assert(result4.ok === false, 'Create: invalid termId → error');
}

// ---------------------------------------------------------------------------
// Tests: createLobbyDoc / createMemberDoc
// ---------------------------------------------------------------------------

{
  const doc = createLobbyDoc('term-1', 'staff-hod-1', 'staff-hod-1', 'hod', now);
  assert(doc._id.length > 0, 'createLobbyDoc: generates _id');
  assert(doc.termId === 'term-1', 'createLobbyDoc: termId set');
  assert(doc.leaderStaffId === 'staff-hod-1', 'createLobbyDoc: leaderStaffId set');
  assert(doc.initiatedByRole === 'hod', 'createLobbyDoc: initiatedByRole set');
  assert(doc.status === 'OPEN', 'createLobbyDoc: status OPEN');
  assert(doc.generationId === null, 'createLobbyDoc: generationId null');

  const adminDoc = createLobbyDoc('term-1', null, null, 'admin', now);
  assert(adminDoc.leaderStaffId === null, 'createLobbyDoc: admin leaderStaffId null');
  assert(adminDoc.initiatedByStaffId === null, 'createLobbyDoc: admin initiatedByStaffId null');
  assert(adminDoc.initiatedByRole === 'admin', 'createLobbyDoc: admin initiatedByRole admin');

  const member = createMemberDoc('lobby-1', 'staff-hod-2', now);
  assert(member.lobbyId === 'lobby-1', 'createMemberDoc: lobbyId set');
  assert(member.staffId === 'staff-hod-2', 'createMemberDoc: staffId set');
  assert(member.joinedAt === null, 'createMemberDoc: joinedAt null by default');

  const joinedMember = createMemberDoc('lobby-1', 'staff-hod-2', now, now);
  assert(joinedMember.joinedAt === now, 'createMemberDoc: joinedAt set when provided');
}

// ---------------------------------------------------------------------------
// Tests: role helpers
// ---------------------------------------------------------------------------

{
  assert(isAdmin(makeIdentity('admin', 'admin@univ.edu')) === true, 'isAdmin: admin role');
  assert(isAdmin(makeIdentity('lecturer', 'hod@univ.edu')) === false, 'isAdmin: lecturer role');

  assert(isHodLecturer(['HOD', 'LECTURER']) === true, 'isHodLecturer: both roles');
  assert(isHodLecturer(['HOD']) === false, 'isHodLecturer: HOD only');
  assert(isHodLecturer(['LECTURER']) === false, 'isHodLecturer: LECTURER only');
  assert(isHodLecturer([]) === false, 'isHodLecturer: no roles');
}

// ---------------------------------------------------------------------------
// Tests: ACTIVE_LOBBY_STATUSES
// ---------------------------------------------------------------------------

{
  assert(ACTIVE_LOBBY_STATUSES.has('OPEN'), 'ACTIVE_STATUSES: OPEN');
  assert(ACTIVE_LOBBY_STATUSES.has('GENERATING'), 'ACTIVE_STATUSES: GENERATING');
  assert(!ACTIVE_LOBBY_STATUSES.has('CANCELLED'), 'ACTIVE_STATUSES: not CANCELLED');
  assert(!ACTIVE_LOBBY_STATUSES.has('COMPLETED'), 'ACTIVE_STATUSES: not COMPLETED');
}

report();
