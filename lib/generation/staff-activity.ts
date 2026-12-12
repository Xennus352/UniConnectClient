// ============================================================================
// lib/generation/staff-activity.ts
//
// Authoritative "is this lecturer active for the selected academic term?"
// decision for timetable generation.
//
// DATA-MODEL LIMITATION (audit finding, 2026-11)
// ----------------------------------------------
// The clone has NO per-academic-year lecturer status table. The closest
// existing signals are:
//   • staff.joinedAt / staff.leftDate         (employment window)
//   • users.isActive                          (global account flag)
//   • staffPositionAssignments.startDate/endDate (position tenure)
// There is no `staffAcademicYears` collection and no `academicYearId` on
// staff. This module therefore DERIVES activity from the academic term's
// own date window (academicTerms.startDate/endDate) combined with the
// employment window and the account flag. It does not invent a schema.
//
// Rules (all must hold):
//   1. users.isActive !== false                     → account enabled
//   2. staff.joinedAt is a valid date <= term.endDate
//   3. staff.leftDate is null OR >= term.startDate
//
// Missing employment dates are treated as NOT PROVEN ACTIVE (blocking): the
// business rule says a staff record alone is not evidence of activity.
//
// Pure functions only: no I/O, no server-only import.
// ============================================================================

export interface TermWindow {
  startDate?: string | Date | null;
  endDate?: string | Date | null;
  academicYear?: number | null;
}

export interface StaffActivityRecord {
  staffId: string;
  staffName?: string | null;
  joinedAt?: string | Date | null;
  leftDate?: string | Date | null;
  userId?: string | null;
  userIsActive?: boolean | null;
}

export type StaffActivityStatus =
  | 'ACTIVE'
  | 'ACCOUNT_DISABLED'
  | 'NOT_YET_EMPLOYED'
  | 'LEFT_BEFORE_TERM'
  | 'MISSING_JOINED_AT'
  | 'INVALID_EMPLOYMENT_DATES';

export interface StaffActivityResult {
  staffId: string;
  staffName: string | null;
  status: StaffActivityStatus;
  active: boolean;
  reason: string;
}

function toTime(value: string | Date | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(time) ? time : null;
}

function describeTerm(window: TermWindow): string {
  const start = window.startDate ? String(window.startDate).slice(0, 10) : '?';
  const end = window.endDate ? String(window.endDate).slice(0, 10) : '?';
  return `${start}..${end}${window.academicYear != null ? ` (AY ${window.academicYear})` : ''}`;
}

/**
 * Resolve one lecturer's activity for a term. Never assumes activity from the
 * mere existence of a staff row or an ACTIVE assignment status.
 */
export function resolveStaffActivity(
  record: StaffActivityRecord,
  window: TermWindow,
): StaffActivityResult {
  const staffName = record.staffName ?? null;
  const base = { staffId: record.staffId, staffName };

  if (record.userIsActive === false) {
    return {
      ...base,
      status: 'ACCOUNT_DISABLED',
      active: false,
      reason: `Staff account is disabled (users.isActive = false)${staffName ? ` for ${staffName}` : ''}`,
    };
  }

  const joinedAt = toTime(record.joinedAt);
  if (joinedAt === null) {
    if (record.joinedAt != null && record.joinedAt !== '') {
      return {
        ...base,
        status: 'INVALID_EMPLOYMENT_DATES',
        active: false,
        reason: `Staff ${staffName ?? record.staffId} has an invalid joinedAt date (${String(record.joinedAt)})`,
      };
    }
    return {
      ...base,
      status: 'MISSING_JOINED_AT',
      active: false,
      reason: `Staff ${staffName ?? record.staffId} has no valid joinedAt date; activity for ${describeTerm(window)} cannot be proven`,
    };
  }

  const termStart = toTime(window.startDate);
  const termEnd = toTime(window.endDate);

  if (termEnd !== null && joinedAt > termEnd) {
    return {
      ...base,
      status: 'NOT_YET_EMPLOYED',
      active: false,
      reason: `Staff ${staffName ?? record.staffId} joined on ${new Date(joinedAt).toISOString().slice(0, 10)}, after the term ended (${describeTerm(window)})`,
    };
  }

  if (record.leftDate != null) {
    const leftAt = toTime(record.leftDate);
    if (leftAt === null) {
      return {
        ...base,
        status: 'INVALID_EMPLOYMENT_DATES',
        active: false,
        reason: `Staff ${staffName ?? record.staffId} has an invalid leftDate (${String(record.leftDate)})`,
      };
    }
    if (termStart !== null && leftAt < termStart) {
      return {
        ...base,
        status: 'LEFT_BEFORE_TERM',
        active: false,
        reason: `Staff ${staffName ?? record.staffId} left on ${new Date(leftAt).toISOString().slice(0, 10)}, before the term started (${describeTerm(window)})`,
      };
    }
  }

  return {
    ...base,
    status: 'ACTIVE',
    active: true,
    reason: `Active for ${describeTerm(window)}`,
  };
}

/** Resolve activity for many staff rows. */
export function resolveStaffActivityMap(
  records: StaffActivityRecord[],
  window: TermWindow,
): Map<string, StaffActivityResult> {
  const out = new Map<string, StaffActivityResult>();
  for (const record of records) out.set(record.staffId, resolveStaffActivity(record, window));
  return out;
}
