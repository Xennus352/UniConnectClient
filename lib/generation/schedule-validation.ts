// ============================================================================
// lib/generation/schedule-validation.ts
//
// Central conflict classification used by every schedule-mutation path
// (MOVE / SWAP / SWAP_CELL / CREATE). Mirrors the Java reference rules:
//
//   MOVE (plain block move, Java `update()` semantic):
//     lecturer conflicts            HARD (never forceable)
//     RULE 13 (1 session per
//       assignment/group per day)   HARD (never forceable)
//     same course same day same
//       section                     HARD (never forceable)
//     elective co-location          HARD (never forceable)
//     section/cohort overlap        HARD (never forceable)
//     special block vs COURSE       HARD (never forceable)
//
//   SWAP (block swap, Java `swap()` semantic):
//     lecturer conflicts            HARD (via validateLecturerConflicts)
//     special block vs COURSE       SOFT (forceable)
//     RULE 13 / section overlap /
//       elective rules              NOT CHECKED (kept as Java behaves)
//
//   SWAP_CELL (cell decomposition, Java `swapCell()` semantic):
//     lecturer conflicts            SOFT (forceable)
//     geometry / eligibility        HARD (never forceable)
//
// Every conflict carries a stable code, a severity, a readable message and
// the two affected row ids, so the UI can render it and the audit log can
// persist it. No `server-only`, no lib/mongo — the module is unit-testable.
// ============================================================================

export type ConflictSeverity = 'HARD' | 'SOFT';

export interface ScheduleConflict {
  code: string;
  severity: ConflictSeverity;
  message: string;
  /** Row ids involved (the moved row first when determinable). */
  scheduleIds: string[];
  staffIds?: string[];
  sectionIds?: string[];
  assignmentId?: string | null;
  forceable: boolean;
}

export interface RowLike {
  scheduleId?: string;
  _id?: string;
  id?: string;
  generationAttemptId?: string | null;
  scheduleStatus?: string | null;
  scheduleType?: string | null;
  courseCode?: string | null;
  courseName?: string | null;
  semesterNo?: number | null;
  dayOfWeek: number;
  startPeriodNo?: number | null;
  endPeriodNo?: number | null;
  startSlotId?: string;
  endSlotId?: string;
  sections?: string[] | null;
  sectionIds?: string[] | null;
  sectionName?: string | null;
  staffIds?: string[] | null;
  staffNames?: string[] | null;
  staffName?: string | null;
  staffId?: string | null;
  teachingAssignmentId?: string | null;
  teachingGroupId?: string | null;
  roomId?: string | null;
  roomNumber?: string | null;
  termId?: string | null;
  semesterId?: string | null;
  meetingType?: string | null;
  isRequired?: boolean | null;
}

const rowId = (r: RowLike): string => r.scheduleId ?? r._id ?? r.id ?? '';

/** Java `sameSemesterCourse`/`sameSemester` heuristic — unknown on either side means "same". */
export function sameSemesterRows(a: RowLike, b: RowLike): boolean {
  const sa = a.semesterId ?? (a.semesterNo != null ? `semester-${a.semesterNo}` : null);
  const sb = b.semesterId ?? (b.semesterNo != null ? `semester-${b.semesterNo}` : null);
  if (!sa || !sb) return true;
  return sa === sb;
}
const spanOf = (r: RowLike): [number, number] => {
  const s = r.startPeriodNo ?? 0;
  const e = r.endPeriodNo ?? s;
  return [s, e];
};
const overlaps = (a: [number, number], b: [number, number]) => a[0] <= b[1] && b[0] <= a[1];
const notCancelled = (r: RowLike) => (r.scheduleStatus ?? 'PENDING') !== 'CANCELLED';

const sectionSet = (r: RowLike): Set<string> =>
  new Set(
    (r.sections && r.sections.length ? r.sections : r.sectionIds && r.sectionIds.length ? r.sectionIds : r.sectionName ? [r.sectionName] : [])
      .map((s) => String(s).trim())
      .filter(Boolean),
  );

const staffSet = (r: RowLike): Set<string> => {
  const ids = (r.staffIds && r.staffIds.length ? r.staffIds : []).map((s) => String(s).trim()).filter(Boolean);
  if (ids.length) return new Set(ids);
  const names = (r.staffNames && r.staffNames.length ? r.staffNames : []).map((s) => String(s).trim()).filter(Boolean);
  if (names.length) return new Set(names);
  const one = r.staffName ?? r.staffId;
  return one ? new Set([String(one).trim()]) : new Set();
};

const assignmentKey = (r: RowLike): string | null =>
  r.teachingGroupId ? `g:${r.teachingGroupId}` : r.teachingAssignmentId ? `a:${r.teachingAssignmentId}` : null;

const intersect = (a: Set<string>, b: Set<string>): boolean => {
  if (a.size === 0 || b.size === 0) return false;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const v of small) if (large.has(v)) return true;
  return false;
};

/** Lecturer clash: candidate staff ∩ other staff on the same day+period — HARD. */
export function findLecturerConflicts(
  candidate: RowLike,
  others: RowLike[],
  movedIds: Set<string> = new Set([rowId(candidate)]),
): ScheduleConflict[] {
  const out: ScheduleConflict[] = [];
  const staff = staffSet(candidate);
  const [cs, ce] = spanOf(candidate);
  for (const other of others) {
    if (!notCancelled(other)) continue;
    if (movedIds.has(rowId(other))) continue;
    if (other.dayOfWeek !== candidate.dayOfWeek) continue;
    const [os, oe] = spanOf(other);
    if (!overlaps([cs, ce], [os, oe])) continue;
    if (!intersect(staff, staffSet(other))) continue;
    out.push({
      code: 'LECTURER_CLASH',
      severity: 'HARD',
      message: `Lecturer clash: ${other.staffName ?? 'a lecturer'} already teaches ${other.courseCode ?? 'a class'} on day ${candidate.dayOfWeek} at the same period`,
      scheduleIds: [rowId(candidate), rowId(other)],
      staffIds: [...staff],
      sectionIds: [...sectionSet(other)],
      forceable: false,
    });
  }
  return out;
}

/** RULE 13: one session per assignment/group per day — HARD. */
export function findRule13Conflicts(candidate: RowLike, others: RowLike[]): ScheduleConflict[] {
  const key = assignmentKey(candidate);
  if (!key) return [];
  const out: ScheduleConflict[] = [];
  for (const other of others) {
    if (!notCancelled(other)) continue;
    if (rowId(other) === rowId(candidate)) continue;
    if (other.dayOfWeek !== candidate.dayOfWeek) continue;
    if (assignmentKey(other) !== key) continue;
    out.push({
      code: 'RULE_13',
      severity: 'HARD',
      message: 'One session per teaching assignment is allowed per day',
      scheduleIds: [rowId(candidate), rowId(other)],
      assignmentId: candidate.teachingAssignmentId ?? candidate.teachingGroupId ?? null,
      sectionIds: [...sectionSet(other)],
      forceable: false,
    });
  }
  return out;
}

/** Same course code on the same day covering a shared section — HARD. */
export function findSameCourseSameDayConflicts(candidate: RowLike, others: RowLike[]): ScheduleConflict[] {
  const code = candidate.courseCode;
  if (!code) return [];
  const candSections = sectionSet(candidate);
  if (candSections.size === 0) return [];
  const out: ScheduleConflict[] = [];
  for (const other of others) {
    if (!notCancelled(other)) continue;
    if (rowId(other) === rowId(candidate)) continue;
    if (other.dayOfWeek !== candidate.dayOfWeek) continue;
    if (other.courseCode !== code) continue;
    if (!intersect(candSections, sectionSet(other))) continue;
    out.push({
      code: 'SAME_COURSE_SAME_DAY',
      severity: 'HARD',
      message: `${code} is already scheduled for one of these sections on day ${candidate.dayOfWeek}`,
      scheduleIds: [rowId(candidate), rowId(other)],
      sectionIds: [...sectionSet(other)],
      forceable: false,
    });
  }
  return out;
}

/**
 * Elective co-location: two is_required=false courses may share an IDENTICAL
 * window (same start+end period) when their lecturers differ. Otherwise HARD.
 * `isRequiredByCourseCode` resolves the course's isRequired flag (defaults to
 * required=true when unknown, which makes co-location never apply).
 */
export function findElectiveConflicts(
  candidate: RowLike,
  others: RowLike[],
  isRequiredByCourseCode: Map<string, boolean>,
): ScheduleConflict[] {
  const code = candidate.courseCode;
  if (!code) return [];
  const candidateRequired = isRequiredByCourseCode.get(code) ?? true;
  if (candidateRequired) return []; // elective rules never apply to mandatory courses
  const candSections = sectionSet(candidate);
  const candStaff = staffSet(candidate);
  const [cs, ce] = spanOf(candidate);
  const out: ScheduleConflict[] = [];
  for (const other of others) {
    if (!notCancelled(other)) continue;
    if (rowId(other) === rowId(candidate)) continue;
    if (other.dayOfWeek !== candidate.dayOfWeek) continue;
    if (!other.courseCode) continue;
    if (!sameSemesterRows(candidate, other)) continue; // Java: elective co-location is semester-scoped
    const otherRequired = isRequiredByCourseCode.get(other.courseCode) ?? true;
    if (otherRequired) continue;
    if (!intersect(candSections, sectionSet(other))) continue;
    const [os, oe] = spanOf(other);
    const identicalWindow = cs === os && ce === oe;
    if (identicalWindow && !intersect(candStaff, staffSet(other))) continue;
    out.push({
      code: 'ELECTIVE_CO_LOCATION',
      severity: 'HARD',
      message: identicalWindow
        ? `Elective ${code} clashes with ${other.courseCode} for the same lecturer in an identical window`
        : `Electives ${code} and ${other.courseCode} may only co-locate on an identical window`,
      scheduleIds: [rowId(candidate), rowId(other)],
      sectionIds: [...candSections],
      staffIds: [...candStaff],
      forceable: false,
    });
  }
  return out;
}

/** Section/cohort overlap on the same day+period — HARD for the create/move semantic. */
export function findSectionOverlapConflicts(candidate: RowLike, others: RowLike[]): ScheduleConflict[] {
  const candSections = sectionSet(candidate);
  if (candSections.size === 0) return [];
  const [cs, ce] = spanOf(candidate);
  const out: ScheduleConflict[] = [];
  for (const other of others) {
    if (!notCancelled(other)) continue;
    if (rowId(other) === rowId(candidate)) continue;
    if (other.dayOfWeek !== candidate.dayOfWeek) continue;
    if (!sameSemesterRows(candidate, other)) continue; // Java: sections are shared across semesters — only same-semester co-existence conflicts
    const [os, oe] = spanOf(other);
    if (!overlaps([cs, ce], [os, oe])) continue;
    if (!intersect(candSections, sectionSet(other))) continue;
    out.push({
      code: 'SECTION_OVERLAP',
      severity: 'HARD',
      message: `Section overlap: ${other.sectionName ?? [...sectionSet(other)].join('+')} already has ${other.courseCode ?? 'a class'} on day ${candidate.dayOfWeek} at the same period`,
      scheduleIds: [rowId(candidate), rowId(other)],
      sectionIds: [...sectionSet(other)],
      forceable: false,
    });
  }
  return out;
}

/** Special block (non-COURSE) overlapping a COURSE row — SOFT (forceable for swap). */
export function findSpecialBlockCourseConflicts(candidate: RowLike, others: RowLike[]): ScheduleConflict[] {
  if (candidate.scheduleType === 'COURSE') return [];
  const [cs, ce] = spanOf(candidate);
  const out: ScheduleConflict[] = [];
  for (const other of others) {
    if (!notCancelled(other)) continue;
    if (rowId(other) === rowId(candidate)) continue;
    if (other.dayOfWeek !== candidate.dayOfWeek) continue;
    if (other.scheduleType !== 'COURSE') continue;
    const [os, oe] = spanOf(other);
    if (!overlaps([cs, ce], [os, oe])) continue;
    out.push({
      code: 'SPECIAL_BLOCK_OVER_COURSE',
      severity: 'SOFT',
      message: `${candidate.scheduleType ?? 'Session'} overlaps ${other.courseCode ?? 'a COURSE session'} on day ${candidate.dayOfWeek}`,
      scheduleIds: [rowId(candidate), rowId(other)],
      forceable: true,
    });
  }
  return out;
}

/**
 * Elective co-location: two is_required=false courses may share an IDENTICAL
 * window (same start+end period) when their lecturers differ. Otherwise HARD.
 * `isRequiredByCourseCode` resolves the course's isRequired flag (defaults to
 * required=true when unknown, which makes co-location never apply).
 */

export const mergeConflicts = (lists: ScheduleConflict[][]): ScheduleConflict[] => {
  const out: ScheduleConflict[] = [];
  for (const list of lists) out.push(...list);
  return out;
};

/**
 * MOVE (Java `update()` semantics): full pipeline, nothing forceable.
 * The moved row is excluded from `others`.
 */
export function validateMove(
  candidate: RowLike,
  others: RowLike[],
  isRequiredByCourseCode: Map<string, boolean>,
): ScheduleConflict[] {
  const conflicts = mergeConflicts([
    findLecturerConflicts(candidate, others),
    findRule13Conflicts(candidate, others),
    findSameCourseSameDayConflicts(candidate, others),
    findElectiveConflicts(candidate, others, isRequiredByCourseCode),
    findSectionOverlapConflicts(candidate, others),
  ]);
  // Java (validateNoConflicts, non-COURSE branch): a special block may never
  // be placed over a COURSE slot — HARD, matching create/update semantics.
  if (candidate.scheduleType && candidate.scheduleType !== 'COURSE') {
    conflicts.push(
      ...findSpecialBlockCourseConflicts(candidate, others).map((c) => ({ ...c, severity: 'HARD' as ConflictSeverity, forceable: false })),
    );
  }
  // A COURSE candidate MAY share a cell with a special block (stacked intent)
  // — no reverse rule, mirroring Java.
  return conflicts;
}

/**
 * SWAP (block swap, Java `swap()` semantics):
 *   HARD  – lecturer conflicts (validateLecturerConflicts, throws)
 *   SOFT  – special-block vs COURSE ("a COURSE session already occupies this slot")
 * RULE 13 / section overlap / elective rules / same-course rules are not checked.
 * `movedIds` excludes the swap pair from the occupancy base (Java excludes the two swapped classes).
 */
export function validateBlockSwap(
  candidate: RowLike,
  partner: RowLike,
  others: RowLike[],
): ScheduleConflict[] {
  const movedIds = new Set([rowId(candidate), rowId(partner)]);
  const lecturerConflicts = mergeConflicts([
    findLecturerConflicts(candidate, others, movedIds),
    findLecturerConflicts(partner, others, movedIds),
  ]);
  const soft = mergeConflicts([
    findSpecialBlockCourseConflicts(candidate, others),
    findSpecialBlockCourseConflicts(partner, others),
  ]);
  return [...lecturerConflicts, ...soft];
}

/** SWAP_CELL: lecturer conflicts are SOFT/forceable, geometry rules HARD via caller. */
export function validateCellSwap(
  candidate: RowLike,
  others: RowLike[],
  movedIds: Set<string>,
): ScheduleConflict[] {
  return findLecturerConflicts(candidate, others, movedIds).map((c) => ({
    ...c,
    severity: 'SOFT' as ConflictSeverity,
    forceable: true,
  }));
}

/**
 * SWAP_CELL (Java `collectCellSwapConflicts`): lecturer clashes only, SOFT/forceable.
 *
 * Java checks ALL replacement parts (source & partner, before/exchanged/after),
 * in placement order, against the whole generation's staff-keyed occupancy
 * (every semester). Parts become occupancy as they are placed so a swap
 * between two classes of the same lecturer is cross-checked too. The two
 * swapped parents are excluded from the occupancy base.
 */
export function findCellSwapConflicts(
  parts: RowLike[],
  others: RowLike[],
  movedIds: Set<string>,
): ScheduleConflict[] {
  const out: ScheduleConflict[] = [];
  const placed: RowLike[] = [];
  for (const part of parts) {
    out.push(
      ...findLecturerConflicts(part, [...others, ...placed], movedIds).map((c) => ({
        ...c,
        severity: 'SOFT' as ConflictSeverity,
        forceable: true,
      })),
    );
    placed.push(part);
  }
  // Java: messages.stream().distinct() — identical clashes reported once.
  const seen = new Set<string>();
  return out.filter((c) => {
    const key = `${c.code}:${c.scheduleIds.join(',')}:${c.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Split conflicts by severity. */
export const hardConflicts = (conflicts: ScheduleConflict[]): ScheduleConflict[] =>
  conflicts.filter((c) => c.severity === 'HARD');
export const softConflicts = (conflicts: ScheduleConflict[]): ScheduleConflict[] =>
  conflicts.filter((c) => c.severity === 'SOFT');
