// ============================================================================
// lib/academic-year.ts
// Dynamic academic year helpers based on the actual date.
// Academic years run from November 1 to October 31.
//
// This module is pure read logic plus explicit, opt-in write helpers used by
// scripts/rollover-academic-year.ts, scripts/setup-academic-years.dynamic.js
// and the admin-only POST /api/academic-years/rollover.
// ============================================================================

import type { Db } from 'mongodb';

/** Academic year numbers are the start year, e.g. 2026 => AY 2026–2027. */
export const ACADEMIC_YEAR_START_MONTH = 11; // November

export function getAcademicYearFromDate(date: Date = new Date()): number {
  const year = date.getFullYear();
  const month = date.getMonth() + 1; // 1–12
  return month >= ACADEMIC_YEAR_START_MONTH ? year : year - 1;
}

export function getCurrentAcademicYear(now: Date = new Date()): number {
  return getAcademicYearFromDate(now);
}

export function getAcademicYearStartDate(academicYear: number): string {
  return `${academicYear}-11-01`;
}

export function getAcademicYearEndDate(academicYear: number): string {
  return `${academicYear + 1}-10-31`;
}

export function getAcademicYearRange(academicYear: number): [number, number] {
  return [academicYear, academicYear + 1];
}

/**
 * Display label for an academic year that is stored as its start year.
 * `2026` → `2026-2027`. Idempotent: `2026-2027` (and `2026–2027`) come back
 * unchanged. Use this everywhere an academic year is shown to a person.
 */
export function formatAcademicYear(year: number | string | null | undefined): string {
  if (year == null || year === '') return '';
  const raw = String(year).trim();
  const match = /(\d{4})\s*[–—-]\s*(\d{4})/.exec(raw);
  if (match) return `${match[1]}-${match[2]}`;
  const start = Number(raw);
  if (Number.isFinite(start)) return `${start}-${start + 1}`;
  return raw;
}

/** Deterministic termIds for an academic year (midterm + final). */
export function generateTermIds(academicYear: number): [string, string] {
  return [
    `term-midterm-${academicYear}-${academicYear + 1}`,
    `term-final-${academicYear}-${academicYear + 1}`,
  ];
}

export function isDateInAcademicYear(date: Date, academicYear: number): boolean {
  const start = new Date(getAcademicYearStartDate(academicYear));
  const end = new Date(`${getAcademicYearEndDate(academicYear)}T23:59:59.999Z`);
  return date >= start && date <= end;
}

export interface DynamicAcademicYearData {
  academicYear: number;
  startDate: string;
  endDate: string;
  status: 'ACTIVE' | 'UPCOMING';
  termIds: [string, string];
}

/**
 * Data for the current academic year and the next (upcoming) one, derived
 * from the given date. Nothing here writes to the database.
 */
export function getDynamicAcademicYearData(now: Date = new Date()): DynamicAcademicYearData[] {
  const currentAY = getAcademicYearFromDate(now);
  return [currentAY, currentAY + 1].map((ay, i) => ({
    academicYear: ay,
    startDate: getAcademicYearStartDate(ay),
    endDate: getAcademicYearEndDate(ay),
    status: i === 0 ? 'ACTIVE' : 'UPCOMING',
    termIds: generateTermIds(ay),
  }));
}

export interface DynamicAcademicYearInserterOptions {
  /** Insert even when matching term rows already exist. Default: false */
  force?: boolean;
  /** Skip entries whose termIds are already present. Default: true */
  skipIfExists?: boolean;
}

/**
 * Idempotently insert midterm/final term rows for the current and next
 * academic year. Never updates or deletes existing rows.
 */
export async function insertDynamicAcademicYears(
  db: Db,
  options: DynamicAcademicYearInserterOptions = {},
): Promise<{ inserted: string[]; skipped: string[] }> {
  const { force = false, skipIfExists = true } = options;
  const terms = db.collection<
    { _id: string; academicYear?: number; startDate?: string; endDate?: string; status?: string }
  >('academicTerms');
  const inserted: string[] = [];
  const skipped: string[] = [];

  for (const data of getDynamicAcademicYearData()) {
    for (const termId of data.termIds) {
      if (!force && skipIfExists) {
        const existing = await terms.findOne({ _id: termId as string }, { projection: { _id: 1 } });
        if (existing) {
          skipped.push(termId);
          continue;
        }
      }
      await terms.updateOne(
        { _id: termId },
        {
          $setOnInsert: {
            academicYear: data.academicYear,
            startDate: data.startDate,
            endDate: data.endDate,
            status: data.status,
            examTypeId: termId.startsWith('term-midterm-') ? 'exam-type-midterm' : 'exam-type-final',
          },
        },
        { upsert: true },
      );
      inserted.push(termId);
    }
  }

  return { inserted, skipped };
}

/**
 * Read-only report of the terms applicable to the running date. It performs
 * NO writes — callers decide whether they want to change statuses.
 */
export async function updateActiveTermByDate(db: Db, now: Date = new Date()): Promise<void> {
  const terms = db.collection('academicTerms');
  const ay = getCurrentAcademicYear(now);
  const current = await terms.find({ academicYear: ay }).toArray();
  console.log(`Academic year ${ay} (${getAcademicYearStartDate(ay)} → ${getAcademicYearEndDate(ay)}):`);
  for (const t of current) {
    console.log(`  - ${String(t._id ?? '(unknown)')}: ${t.status ?? 'NO STATUS'}`);
  }
}

export interface AcademicYearSummary {
  academicYear: number;
  startDate: string | null;
  endDate: string | null;
  status: string;
  termCount: number;
}

export interface AcademicYearConfig {
  currentAcademicYear: number;
  activeTerms: Array<Record<string, unknown>>;
  allYears: AcademicYearSummary[];
}

/** Read-only snapshot used by the setup script for reporting. */
export async function getAcademicYearConfig(db: Db): Promise<AcademicYearConfig> {
  const terms = await db.collection('academicTerms').find({}).sort({ startDate: -1 }).toArray();
  const byYear = new Map<number, typeof terms>();
  for (const t of terms) {
    const ay = typeof t.academicYear === 'number' ? t.academicYear : Number(t.academicYear);
    if (Number.isNaN(ay)) continue;
    const list = byYear.get(ay) ?? [];
    list.push(t);
    byYear.set(ay, list);
  }
  const allYears = [...byYear.entries()]
    .map(([ay, list]) => ({
      academicYear: ay,
      startDate: (list[0]?.startDate as string) ?? null,
      endDate: (list[0]?.endDate as string) ?? null,
      status: (list[0]?.status as string) ?? 'UNKNOWN',
      termCount: list.length,
    }))
    .sort((a, b) => b.academicYear - a.academicYear);
  const activeTerms = terms.filter((t) => t.status === 'ACTIVE');
  return {
    currentAcademicYear: getCurrentAcademicYear(),
    activeTerms: activeTerms as unknown as Array<Record<string, unknown>>,
    allYears,
  };
}

// ============================================================================
// Academic-year rollover
//
// The academic year is date-derived (1 Nov – 31 Oct). A rollover:
//   1. adopts (or creates) the regular base term for the current academic year,
//   2. copies the previous year's non-cancelled teaching assignments and their
//      combined-class groups into it, remapping every group member id,
//   3. applies year-level statuses: current year ACTIVE, next year UPCOMING,
//      every earlier year INACTIVE.
//
// It is deliberately idempotent: re-running in the same academic year never
// duplicates assignments, never overwrites a term that is manually managed,
// and never rewrites an already-correct status. `dryRun` performs no writes.
// ============================================================================

export type AcademicTermStatus = 'ACTIVE' | 'UPCOMING' | 'INACTIVE';

export interface AcademicTermDoc {
  _id: string;
  academicYear?: number | string | null;
  startDate?: string | null;
  endDate?: string | null;
  status?: string | null;
  examTypeId?: string | null;
}

/** A teaching assignment as stored in `teachingAssignments`. */
interface RolloverAssignmentDoc {
  _id: string;
  termId: string;
  courseId: string;
  staffId: string;
  sectionId: string;
  assignmentStatus?: string | null;
  assignedAt?: Date | string | null;
  assignedByStaffId?: string | null;
  [key: string]: unknown;
}

type RolloverGroupMember =
  | string
  | ({ assignmentId?: string | null } & Record<string, unknown>);

/** A combined class as stored in `teachingAssignmentGroups`. */
interface RolloverGroupDoc {
  _id: string;
  termId: string;
  courseId: string;
  members?: RolloverGroupMember[] | null;
  createdAt?: Date | string | null;
  [key: string]: unknown;
}

export interface AcademicYearRolloverOptions {
  /** Report the plan without writing anything. Default: false. */
  dryRun?: boolean;
  /** Copy assignments/groups into the target base term. Default: true. */
  copyAssignments?: boolean;
}

export interface AcademicYearRolloverReport {
  targetAcademicYear: number;
  /** The regular (non-exam) base term that owns this year's teaching data. */
  targetTermId: string;
  baseTermCreated: boolean;
  baseTermAdopted: boolean;
  baseTermDatesUpdated: boolean;
  sourceTermId: string | null;
  assignmentsCopied: number;
  assignmentsAlreadyPresent: number;
  groupsCopied: number;
  groupsSkippedEmpty: number;
  statusChanges: Array<{ termId: string; from: string | null; to: AcademicTermStatus }>;
  dryRun: boolean;
  notes: string[];
}

/** Deterministic id for the regular (non-exam) base term of an academic year. */
export function baseTermId(academicYear: number): string {
  return `term-base-${academicYear}-${academicYear + 1}`;
}

function academicYearOf(term: AcademicTermDoc): number | null {
  const value = Number(term.academicYear);
  return Number.isFinite(value) ? value : null;
}

function newestStartFirst(a: AcademicTermDoc, b: AcademicTermDoc): number {
  return String(b.startDate ?? '').localeCompare(String(a.startDate ?? ''));
}

function statusForAcademicYear(termYear: number, targetYear: number): AcademicTermStatus {
  if (termYear === targetYear) return 'ACTIVE';
  if (termYear === targetYear + 1) return 'UPCOMING';
  return 'INACTIVE';
}

/**
 * Roll the teaching data forward to the academic year that contains `now`.
 *
 * The previous year's base term is the newest regular (non-exam) term before
 * the target year that actually owns non-cancelled assignments. Its rows are
 * copied, not moved: history keeps its own term. Combined-class member ids are
 * remapped to the copied assignment ids so the new year's groups are valid.
 */
export async function rolloverAcademicYear(
  db: Db,
  now: Date = new Date(),
  options: AcademicYearRolloverOptions = {},
): Promise<AcademicYearRolloverReport> {
  const dryRun = options.dryRun === true;
  const copyAssignments = options.copyAssignments !== false;
  const targetYear = getCurrentAcademicYear(now);
  const targetStartDate = getAcademicYearStartDate(targetYear);
  const targetEndDate = getAcademicYearEndDate(targetYear);
  const canonicalBaseId = baseTermId(targetYear);

  const terms = db.collection<AcademicTermDoc>('academicTerms');
  const assignments = db.collection<RolloverAssignmentDoc>('teachingAssignments');
  const groups = db.collection<RolloverGroupDoc>('teachingAssignmentGroups');

  const report: AcademicYearRolloverReport = {
    targetAcademicYear: targetYear,
    targetTermId: canonicalBaseId,
    baseTermCreated: false,
    baseTermAdopted: false,
    baseTermDatesUpdated: false,
    sourceTermId: null,
    assignmentsCopied: 0,
    assignmentsAlreadyPresent: 0,
    groupsCopied: 0,
    groupsSkippedEmpty: 0,
    statusChanges: [],
    dryRun,
    notes: [],
  };

  const existingTerms = await terms.find({}).toArray();
  const existingById = new Map(existingTerms.map((term) => [term._id, { ...term }]));

  // -------------------------------------------------------------------------
  // 1. Resolve the target regular base term.
  //
  // The clone's original base term is `term-active` and it already owns the
  // AY 2026 assignments. Adopt it instead of creating a duplicate regular term
  // for the same year. Future years use the deterministic `term-base-YYYY-YYYY`.
  // -------------------------------------------------------------------------
  let baseTerm = existingById.get(canonicalBaseId) ?? null;
  if (!baseTerm) {
    const regularForYear = existingTerms
      .filter((term) => !term.examTypeId && academicYearOf(term) === targetYear)
      .sort(newestStartFirst);
    baseTerm = regularForYear.find((term) => term._id === 'term-active') ?? regularForYear[0] ?? null;
  }

  if (!baseTerm) {
    baseTerm = {
      _id: canonicalBaseId,
      academicYear: targetYear,
      startDate: targetStartDate,
      endDate: targetEndDate,
      // Created UPCOMING on purpose: if the copy below fails, the half-filled
      // term must not become the app's default term. The status pass at the end
      // promotes it to ACTIVE only after the teaching data is in place.
      status: 'UPCOMING',
    };
    report.baseTermCreated = true;
    if (!dryRun) {
      await terms.updateOne({ _id: baseTerm._id }, { $setOnInsert: baseTerm }, { upsert: true });
    }
  } else {
    report.baseTermAdopted = baseTerm._id !== canonicalBaseId;
    if (baseTerm.startDate !== targetStartDate || baseTerm.endDate !== targetEndDate) {
      report.baseTermDatesUpdated = true;
      if (!dryRun) {
        await terms.updateOne(
          { _id: baseTerm._id },
          { $set: { startDate: targetStartDate, endDate: targetEndDate } },
        );
      }
    }
  }
  report.targetTermId = baseTerm._id;

  // -------------------------------------------------------------------------
  // 2. Ensure the current and next year's exam terms exist. Status is applied
  //    by the final pass, not by `$setOnInsert`, so reruns stay consistent.
  // -------------------------------------------------------------------------
  const termsForStatus = new Map<string, AcademicTermDoc>(existingById);
  termsForStatus.set(baseTerm._id, {
    ...baseTerm,
    startDate: targetStartDate,
    endDate: targetEndDate,
  });

  for (const year of [targetYear, targetYear + 1]) {
    const defs: Array<[string, string]> = [
      [`term-midterm-${year}-${year + 1}`, 'exam-type-midterm'],
      [`term-final-${year}-${year + 1}`, 'exam-type-final'],
    ];
    for (const [id, examTypeId] of defs) {
      if (termsForStatus.has(id)) continue;
      const doc: AcademicTermDoc = {
        _id: id,
        academicYear: year,
        startDate: getAcademicYearStartDate(year),
        endDate: getAcademicYearEndDate(year),
        status: statusForAcademicYear(year, targetYear),
        examTypeId,
      };
      termsForStatus.set(id, doc);
      if (!dryRun) {
        await terms.updateOne({ _id: id }, { $setOnInsert: doc }, { upsert: true });
      }
    }
  }

  // -------------------------------------------------------------------------
  // 3. Copy the previous year's teaching data.
  //
  // If the target term already contains manually managed rows (no rollover
  // marker), it is treated as authoritative and the copy is skipped. Rows that
  // were created by an earlier rollover are resumable: only missing rows are
  // inserted, matched by their source id.
  // -------------------------------------------------------------------------
  let sourceTerm: AcademicTermDoc | null = null;
  const assignmentIdMap = new Map<string, string>();

  if (copyAssignments) {
    const previousRegularTerms = existingTerms
      .filter(
        (term) => !term.examTypeId && (academicYearOf(term) ?? Number.NEGATIVE_INFINITY) < targetYear,
      )
      .sort(
        (a, b) =>
          (academicYearOf(b) ?? 0) - (academicYearOf(a) ?? 0) || newestStartFirst(a, b),
      );

    for (const candidate of previousRegularTerms) {
      const count = await assignments.countDocuments({
        termId: candidate._id,
        assignmentStatus: { $ne: 'CANCELLED' },
      });
      if (count > 0) {
        sourceTerm = candidate;
        break;
      }
    }

    if (!sourceTerm) {
      report.notes.push(
        'no earlier regular term owns active teaching assignments; nothing to copy',
      );
    } else {
      report.sourceTermId = sourceTerm._id;
      const manualAssignmentsOnTarget = await assignments.countDocuments({
        termId: baseTerm._id,
        rolledFromAssignmentId: { $exists: false },
      });
      if (manualAssignmentsOnTarget > 0) {
        report.notes.push(
          `target term ${baseTerm._id} already has ${manualAssignmentsOnTarget} manually managed ` +
            'assignment(s); automatic copy skipped',
        );
        // Keep the source term out of the group-copy stage: without copied
        // assignments there are no valid member ids to remap.
        sourceTerm = null;
      } else {
        const sourceAssignments = await assignments
          .find({ termId: sourceTerm._id, assignmentStatus: { $ne: 'CANCELLED' } })
          .toArray();
        const sourceAssignmentIds = sourceAssignments.map((assignment) => assignment._id);

        const existingCopies = sourceAssignmentIds.length
          ? await assignments
              .find({
                termId: baseTerm._id,
                rolledFromAssignmentId: { $in: sourceAssignmentIds },
              })
              .toArray()
          : [];
        for (const copy of existingCopies) {
          const sourceId =
            typeof copy.rolledFromAssignmentId === 'string' ? copy.rolledFromAssignmentId : null;
          if (sourceId) assignmentIdMap.set(sourceId, copy._id);
        }
        report.assignmentsAlreadyPresent = existingCopies.length;

        const toInsert: RolloverAssignmentDoc[] = [];
        for (const source of sourceAssignments) {
          if (assignmentIdMap.has(source._id)) continue;
          const {
            _id: sourceId,
            termId: _sourceTermId,
            assignedAt: _sourceAssignedAt,
            assignedByStaffId,
            ...rest
          } = source;
          const newAssignmentId = `ta-${crypto.randomUUID()}`;
          toInsert.push({
            ...rest,
            _id: newAssignmentId,
            termId: baseTerm._id,
            assignedAt: now,
            assignedByStaffId: assignedByStaffId ?? null,
            rolledFromTermId: sourceTerm._id,
            rolledFromAssignmentId: sourceId,
          });
          assignmentIdMap.set(sourceId, newAssignmentId);
        }

        if (toInsert.length > 0) {
          if (!dryRun) await assignments.insertMany(toInsert);
          report.assignmentsCopied = toInsert.length;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 4. Copy combined-class groups, remapping every member id to its new
  //    assignment. Members that were cancelled (or otherwise not copied) are
  //    dropped; a group left with no members is not created.
  // -------------------------------------------------------------------------
  if (copyAssignments && sourceTerm) {
    const manualGroupsOnTarget = await groups.countDocuments({
      termId: baseTerm._id,
      rolledFromGroupId: { $exists: false },
    });
    if (manualGroupsOnTarget > 0) {
      report.notes.push(
        `target term ${baseTerm._id} already has ${manualGroupsOnTarget} manually managed ` +
          'group(s); automatic group copy skipped',
      );
    } else {
      const sourceGroups = await groups.find({ termId: sourceTerm._id }).toArray();
      const sourceGroupIds = sourceGroups.map((group) => group._id);
      const existingGroupCopies = sourceGroupIds.length
        ? await groups
            .find({ termId: baseTerm._id, rolledFromGroupId: { $in: sourceGroupIds } })
            .toArray()
        : [];
      const copiedGroupIds = new Set(
        existingGroupCopies
          .map((group) => (typeof group.rolledFromGroupId === 'string' ? group.rolledFromGroupId : ''))
          .filter(Boolean),
      );

      const toInsert: RolloverGroupDoc[] = [];
      for (const source of sourceGroups) {
        if (copiedGroupIds.has(source._id)) continue;

        const sourceMembers = source.members ?? [];
        const members: RolloverGroupMember[] = [];
        for (const member of sourceMembers) {
          if (typeof member === 'string') {
            const mapped = assignmentIdMap.get(member);
            if (mapped) members.push(mapped);
            continue;
          }
          const sourceAssignmentId =
            typeof member.assignmentId === 'string' ? member.assignmentId : '';
          const mapped = sourceAssignmentId
            ? assignmentIdMap.get(sourceAssignmentId)
            : undefined;
          if (mapped) members.push({ ...member, assignmentId: mapped });
        }

        if (sourceMembers.length > 0 && members.length === 0) {
          report.groupsSkippedEmpty += 1;
          continue;
        }

        const {
          _id: sourceGroupId,
          termId: _sourceTermId,
          createdAt: _sourceCreatedAt,
          groupId: legacyGroupId,
          neonGroupId: legacyNeonGroupId,
          ...rest
        } = source;
        const groupUuid = crypto.randomUUID();
        toInsert.push({
          ...rest,
          _id: `tag-${groupUuid}`,
          termId: baseTerm._id,
          createdAt: now,
          members,
          ...(legacyGroupId !== undefined ? { groupId: groupUuid } : {}),
          ...(legacyNeonGroupId !== undefined ? { neonGroupId: groupUuid } : {}),
          rolledFromTermId: sourceTerm._id,
          rolledFromGroupId: sourceGroupId,
        });
      }

      if (toInsert.length > 0) {
        if (!dryRun) await groups.insertMany(toInsert);
        report.groupsCopied = toInsert.length;
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5. Apply year-level statuses last. Current year is ACTIVE, next year is
  //    UPCOMING, every earlier year is INACTIVE.
  // -------------------------------------------------------------------------
  for (const [termId, term] of termsForStatus) {
    const termYear = academicYearOf(term);
    if (termYear === null) {
      report.notes.push(`term ${termId} has no numeric academicYear; status left unchanged`);
      continue;
    }
    const desired = statusForAcademicYear(termYear, targetYear);
    if ((term.status ?? null) !== desired) {
      report.statusChanges.push({ termId, from: term.status ?? null, to: desired });
    }
  }

  if (!dryRun && report.statusChanges.length > 0) {
    await terms.bulkWrite(
      report.statusChanges.map((change) => ({
        updateOne: {
          filter: { _id: change.termId },
          update: { $set: { status: change.to } },
        },
      })),
    );
  }

  return report;
}