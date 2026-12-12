// ============================================================================
// Timetable lobby — pure business logic + document types.
//
// Mirrors Spring Boot TimetableLobbyService
// (D:\UniConnect\UniConnectProductionServer\src\main\java\com\unicconnect\service\TimetableLobbyService.java)
//
// Key design decisions:
//
// 1. HOD-led lobby: leader = current HOD+LECTURER staff. Generate requires ALL
//    invited members to have joined (readiness rule).
//
// 2. Admin-led lobby: System Admin can create a lobby, optionally invite HODs,
//    and start generation WITHOUT waiting for HODs to join. The admin is the
//    initiator (recorded for audit) but need not hold a staff profile.
//
// 3. Auditability: every lobby records initiatedByStaffId + initiatedByRole so
//    admin-led and HOD-led generation can be distinguished.
//
// 4. No authorization weakening: admin can create/invite/cancel/generate a
//    lobby, but does NOT automatically gain edit/publish/cancel/delete on
//    non-lobby timetable resources. Those remain HOD-only.
//
// NO database imports here — pure functions only. Route handlers perform the
// actual MongoDB calls. Safe to unit test without a database.
// ============================================================================

import type { SessionIdentity } from '@/lib/session';
import type { LobbyStatus } from '@/components/shared/api';
import { formatAcademicYear } from '@/lib/academic-year';

/** Best-effort years from a term id such as term-midterm-2026-2027. */
function academicYearFromTermId(termId: string): string {
  const match = /(\d{4})[-–](\d{4})/.exec(termId);
  return match ? `${match[1]}-${match[2]}` : '';
}

// ---------------------------------------------------------------------------
// Document shapes (Mongo)
// ---------------------------------------------------------------------------

export interface TimetableLobbyDoc {
  _id: string;
  termId: string;
  leaderStaffId: string | null; // null for admin-led lobbies
  initiatedByStaffId: string | null; // who created the lobby (audit)
  initiatedByRole: 'admin' | 'hod'; // audit: who initiated
  status: LobbyStatus;
  generationId: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface TimetableLobbyMemberDoc {
  _id: string;
  lobbyId: string;
  staffId: string;
  invitedAt: Date | string;
  joinedAt: Date | string | null;
}

// ---------------------------------------------------------------------------
// Active lobby statuses (mirrors Java ACTIVE_STATUSES)
// ---------------------------------------------------------------------------

export const ACTIVE_LOBBY_STATUSES = new Set<LobbyStatus>(['OPEN', 'GENERATING']);

// ---------------------------------------------------------------------------
// Pure document constructors
// ---------------------------------------------------------------------------

export function createLobbyDoc(
  termId: string,
  leaderStaffId: string | null,
  initiatedByStaffId: string | null,
  initiatedByRole: 'admin' | 'hod',
  now: Date | string,
): TimetableLobbyDoc {
  return {
    _id: crypto.randomUUID(),
    termId,
    leaderStaffId,
    initiatedByStaffId,
    initiatedByRole,
    status: 'OPEN',
    generationId: null,
    createdAt: now,
    updatedAt: now,
  };
}

export function createMemberDoc(
  lobbyId: string,
  staffId: string,
  invitedAt: Date | string,
  joinedAt: Date | string | null = null,
): TimetableLobbyMemberDoc {
  return {
    _id: crypto.randomUUID(),
    lobbyId,
    staffId,
    invitedAt,
    joinedAt,
  };
}

// ---------------------------------------------------------------------------
// Pure validation results
// ---------------------------------------------------------------------------

export interface ValidationError {
  ok: false;
  message: string;
}

export interface ValidationOk {
  ok: true;
}

export type ValidationResult = ValidationOk | ValidationError;

export function validationError(message: string): ValidationError {
  return { ok: false, message };
}

export function validationOk(): ValidationOk {
  return { ok: true };
}

/** Type guard: narrow ValidationResult to ValidationError. */
export function isValidationError(r: ValidationResult): r is ValidationError {
  return r.ok === false;
}

// ---------------------------------------------------------------------------
// Role checks
// ---------------------------------------------------------------------------

/** Is the user a system admin? */
export function isAdmin(identity: SessionIdentity): boolean {
  return identity.role === 'admin';
}

/** Is the user an active HOD lecturer? */
export function isHodLecturer(staffPositions: string[]): boolean {
  const positions = new Set(staffPositions);
  return positions.has('HOD') && positions.has('LECTURER');
}

// ---------------------------------------------------------------------------
// Pure validation helpers (staffId is the resolved caller's staff id)
// ---------------------------------------------------------------------------

/** Validate lobby creation. */
export function validateCreateLobby(
  identity: SessionIdentity,
  callerStaffId: string | null,
  isAdminLed: boolean,
  body: unknown,
): ValidationResult {
  if (!isAdminLed && !callerStaffId) {
    return validationError('Only HOD lecturers or system admins can create a lobby');
  }
  if (body && typeof body === 'object') {
    const raw = body as Record<string, unknown>;
    const termId = raw.termId;
    if (termId !== undefined && termId !== null && typeof termId !== 'string') {
      return validationError('termId must be a string');
    }
  }
  return validationOk();
}

/** Validate lobby join. */
export function validateJoinLobby(
  lobby: TimetableLobbyDoc,
  members: TimetableLobbyMemberDoc[],
  staffId: string,
): ValidationResult {
  if (!ACTIVE_LOBBY_STATUSES.has(lobby.status)) {
    return validationError('This lobby is no longer open');
  }
  const member = members.find((m) => m.staffId === staffId);
  if (!member) {
    return validationError('You have not been invited to this lobby');
  }
  if (member.joinedAt != null) {
    return validationError('You have already joined this lobby');
  }
  return validationOk();
}

/** Validate lobby invite. */
export function validateInviteLobby(
  lobby: TimetableLobbyDoc,
  members: TimetableLobbyMemberDoc[],
  callerStaffId: string | null,
  targetStaffId: string,
): ValidationResult {
  if (!ACTIVE_LOBBY_STATUSES.has(lobby.status)) {
    return validationError('This lobby is no longer open');
  }
  // Only the leader may invite. Admin-led lobbies have no staff leader;
  // admin callers are authorized by role (checked in route handler).
  if (lobby.leaderStaffId !== null) {
    if (!callerStaffId || lobby.leaderStaffId !== callerStaffId) {
      return validationError('Only the lobby leader can perform this action');
    }
  }
  const already = members.find((m) => m.staffId === targetStaffId);
  if (already) {
    return validationError('This HOD is already in the lobby');
  }
  return validationOk();
}

/** Validate lobby cancel. */
export function validateCancelLobby(
  lobby: TimetableLobbyDoc,
  callerStaffId: string | null,
  isAdminLed: boolean,
): ValidationResult {
  if (!ACTIVE_LOBBY_STATUSES.has(lobby.status)) {
    return validationError('This lobby is no longer active');
  }
  if (lobby.leaderStaffId !== null) {
    if (!callerStaffId || lobby.leaderStaffId !== callerStaffId) {
      return validationError('Only the lobby leader can perform this action');
    }
  }
  // Admin-led: admin callers authorized by role (checked in route handler)
  return validationOk();
}

/** Validate lobby generate. */
export function validateGenerateLobby(
  lobby: TimetableLobbyDoc,
  members: TimetableLobbyMemberDoc[],
  callerStaffId: string | null,
  isAdminLed: boolean,
): ValidationResult {
  if (!ACTIVE_LOBBY_STATUSES.has(lobby.status)) {
    return validationError('This lobby is no longer active');
  }
  // Only the leader may start generation. Admin-led lobbies have no staff
  // leader; admin callers are authorized by role (checked in route handler).
  // A null leader with a non-admin caller is an invalid state — reject.
  if (lobby.leaderStaffId !== null) {
    if (!callerStaffId || lobby.leaderStaffId !== callerStaffId) {
      return validationError('Only the lobby leader can perform this action');
    }
  } else if (!isAdminLed) {
    return validationError('Only the lobby leader can perform this action');
  }

  // Readiness rule: HOD-led lobbies require all invited members to have joined.
  // Admin-led lobbies (initiatedByRole === 'admin') bypass this rule.
  if (!isAdminLed) {
    const waiting = members.filter((m) => m.joinedAt == null).length;
    if (waiting > 0) {
      return validationError(
        `Timetable management is blocked until every invited HOD joins (${waiting} still waiting)`,
      );
    }
  }
  return validationOk();
}

// ---------------------------------------------------------------------------
// Response mappers
// ---------------------------------------------------------------------------

export interface StaffRef {
  staffNo: string;
  staffName: string;
}

export function lobbyToResponse(
  lobby: TimetableLobbyDoc,
  members: TimetableLobbyMemberDoc[],
  staffLookup: Map<string, StaffRef>,
  termYear?: number | string | null,
): unknown {
  const leader = staffLookup.get(lobby.leaderStaffId ?? '');
  const isAdminLobby = lobby.initiatedByRole === 'admin';
  const leaderName = isAdminLobby && !leader
    ? 'System Administrator'
    : leader?.staffName ?? lobby.leaderStaffId ?? 'Unknown';
  const leaderStaffNo = leader?.staffNo ?? '';

  return {
    lobbyId: lobby._id,
    termId: lobby.termId,
    academicYear: formatAcademicYear(termYear ?? academicYearFromTermId(lobby.termId)),
    leaderStaffId: lobby.leaderStaffId ?? '',
    leaderStaffNo,
    leaderName,
    status: lobby.status,
    generationId: lobby.generationId,
    createdAt: iso(lobby.createdAt),
    initiatedByStaffId: lobby.initiatedByStaffId ?? null,
    initiatedByRole: lobby.initiatedByRole,
    members: members.map((m) => {
      const s = staffLookup.get(m.staffId);
      return {
        memberId: m._id,
        staffId: m.staffId,
        staffNo: s?.staffNo ?? '',
        staffName: s?.staffName ?? '',
        unitName: '',
        invitedAt: iso(m.invitedAt),
        joinedAt: iso(m.joinedAt),
        joined: m.joinedAt != null,
      };
    }),
  };
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}
