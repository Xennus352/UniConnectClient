// ============================================================================
// lib/timetable/solver.ts
//
// Pure, in-memory port of the Spring Boot timetable solver
// (TimetableGenerationService.java, D:\UniConnect\UniConnectProductionServer).
//
// NO database imports, NO I/O, NO server-only, no route/mutation code.
// Accepts in-memory input and returns a schedule result or a structured
// failure. Intended for synchronous, deterministic unit testing and for a
// future orchestration layer (Phase 2+) to call.
//
// Hard constraints (canPlace / validation): lecturer overlap, section
// overlap (semester-scoped), slot overlap, one session per course per day,
// consecutive periods (with P3-P4 lunch bridge fallback), elective co-location
// on identical windows, combined-group single-unit placement, capacity <= 30
// period-slots/section, course-semester code match, CS/CT separation,
// lecturer ownership, cancelled-assignment exclusion, combined-group all-or-none
// selection.
// Soft preferences (ordering only, never override hard): day-balance,
// consecutive-capacity preservation, 25% option perturbation, two bounded
// randomized restarts.
// ============================================================================

import type {
  ScheduleStatus,
  ScheduleType,
  MeetingType,
} from '@/components/shared/api';
import { deriveAttemptSeed, isValidSeed } from '../generation/seed.ts';
import { compareSchedules, measureSoftQuality } from '../generation/diversity.ts';
import { computeStructuralIdentityV1 } from '../generation/structural-identity.ts';

// ---------------------------------------------------------------------------
// Domain types (pure, in-memory mirrors of the Spring entity graph).
// ---------------------------------------------------------------------------

export interface StaffRef {
  _id: string;
  staffName: string;
  unitId?: string | null;
  unitName?: string | null;
}

export interface SectionRef {
  _id: string;
  sectionName: string;
}

export interface SemesterRef {
  _id: string;
  semesterNo: number;
}

export interface CourseRef {
  _id: string;
  courseCode: string;
  courseName: string;
  semesterId?: string | null;
  semesterNo?: number | null;
  unitId?: string | null;
  unitName?: string | null;
  isRequired: boolean;
}

export interface TimeSlotRef {
  _id: string;
  periodNo: number;
  startTime: string;
  endTime: string;
  displayOrder?: number;
}

export interface TeachingAssignmentRef {
  _id: string;
  courseId: string;
  course: CourseRef;
  staffId: string;
  staff: StaffRef;
  sectionId: string;
  section: SectionRef;
  assignmentStatus?: string | null;
}

export interface GroupRef {
  _id: string;
  course: CourseRef;
}

export interface TeachingAssignmentGroupMemberRef {
  assignment: TeachingAssignmentRef;
  group: GroupRef;
}

export interface CourseMeetingRequirementRef {
  _id: string;
  courseId: string;
  meetingType: MeetingType;
  sessionsPerWeek: number;
  periodsPerSession: number;
}

// ---------------------------------------------------------------------------
// Solver input / output
// ---------------------------------------------------------------------------

export type CombinedGroupProjectionStatus =
  | 'FULL'
  | 'PROJECTED'
  | 'SINGLE_MEMBER_FALLBACK'
  | 'OUT_OF_SCOPE_NO_MEMBER'
  | 'INVALID_MEMBERS';

/**
 * Per-combined-group audit record emitted by the loader after scope
 * resolution. Every combined group produces exactly one diagnostic, so
 * downstream consumers (validator, worker, reviewers, reports) can see the
 * original membership, the selected scope, and exactly what was/wasn't
 * scheduled.
 */
export interface CombinedGroupProjectionDiagnostic {
  groupId: string;
  groupName?: string | null;
  courseId: string;
  courseCode?: string;
  semesterId: string | null;
  originalMemberIds: string[];
  originalMemberSections: string[];
  /** Members actually admitted to the solver input. */
  effectiveMemberIds: string[];
  effectiveMemberSections: string[];
  /** Members excluded (out of scope or invalid metadata). */
  excludedMemberIds: string[];
  excludedMemberSections: string[];
  /** staffIds of the EFFECTIVE members — identity the combined unit will carry. */
  staffIds: string[];
  status: CombinedGroupProjectionStatus;
  /** What the loader did with the group. */
  action: string;
  /** Machine-readable issues (e.g. MEMBER_NOT_FOUND:<id>, MEMBER_COURSE_MISMATCH:<id>, SINGLE_MEMBER_OUT_OF_SCOPE, GROUP_METADATA_INVALID). */
  issues: string[];
}

export interface SolverInput {
  generationId: string;
  /** semesterId -> Set<sectionId>. null/undefined inside the set = all sections. */
  scope: Map<string, Set<string>> | null;
  assignments: TeachingAssignmentRef[];
  /** groupId -> member list (pre-scoped, non-cancelled). */
  groupMembersByGroup: Map<string, TeachingAssignmentGroupMemberRef[]>;
  /** courseId -> CMR rows sorted by meetingType. */
  requirementsByCourse: Map<string, CourseMeetingRequirementRef[]>;
  timeSlots: TimeSlotRef[]; // sorted by displayOrder ascending
  semesters: Map<string, SemesterRef>;
  sections: Map<string, SectionRef>;
  /**
   * Optional pre-resolved lecturer activity for the selected term. The solver
   * itself does not enforce this (assignment validation does, before solving);
   * it is carried here so every pre-solver consumer sees the same decision.
   * Shape matches `StaffActivityResult` in generation/staff-activity.ts.
   */
  staffActivity?: Map<string, { active: boolean; status: string; reason: string }>;
  /** Per-combined-group projection audit (every group, always emitted). */
  projectionDiagnostics?: CombinedGroupProjectionDiagnostic[];
}

export interface PlacedSchedule {
  generationId: string;
  teachingAssignmentId: string | null;
  teachingGroupId: string | null;
  dayOfWeek: number; // 1..5
  startSlotId: string;
  endSlotId: string;
  startPeriodNo: number;
  endPeriodNo: number;
  scheduleType: ScheduleType;
  scheduleStatus: ScheduleStatus;
  meetingType: MeetingType | null;
  // Denormalized for DTO building by the orchestration layer.
  courseCode: string;
  courseName: string;
  staffName: string;
  staffIds: string[];
  sectionName: string;
  sectionIds: string[];
  semesterId: string | null;
  semesterNo: number | null;
  /**
   * Elective block this row belongs to, or null for required/combined courses.
   *
   * All electives offered to one section in one semester form a single block
   * (`${semesterId}|${sectionId}`) and are deliberately scheduled in the SAME
   * weekly window because a student takes exactly one of them. Downstream
   * consumers (the room allocator) must know this: the alternatives are
   * mutually exclusive, so they may share one physical room instead of
   * competing for it.
   */
  electiveGroup: string | null;
}

export interface SolverPruneCounts {
  /** Dead end because the selected unit had no legal placement left. */
  noOptions: number;
  /** Forward check: not enough unused weekdays for the remaining sessions. */
  forwardCheckDays: number;
  /** Forward check: not enough free period-slots for the remaining sessions. */
  forwardCheckPeriods: number;
  /** Forward check: the next session of a unit had no legal placement. */
  forwardCheckNoPlacement: number;
  /** Elective pattern rejected because of a cross-section lecturer clash. */
  electiveCrossSection: number;
  /** Elective group had no valid shared-window pattern at all. */
  electiveNoPattern: number;
  /** Section weekly period load above the hard capacity cap. */
  capacity: number;
  /** Node budget exhausted for the attempt. */
  nodeLimit: number;
  /** Wall-clock budget exhausted. */
  timeLimit: number;
}

export interface SolverSemesterTiming {
  semester: string;
  units: number;
  nodes: number;
  elapsedMs: number;
}

export interface SolverAttemptDiagnostic {
  attemptIndex: number;
  mode: 'randomized' | 'deterministic_fallback';
  seed: number | null;
  ok: boolean;
  nodes: number;
  backtracks: number;
  elapsedMs: number;
  totalInternalGaps?: number;
  noveltyPercent?: number;
  failureReason?: string | null;
}

export interface SolverDiagnostics {
  electiveCombos: number;
  totalSolveAttempts: number;
  totalNodes: number;
  forwardCheckPrunes: number;
  cacheHits: number;
  cacheMisses: number;
  mrvCalls: number;
  canPlaceCalls: number;
  maxDepth: number;
  placements: number;
  backtracks: number;
  /** Number of full candidate-list generations (MRV + forward check). */
  candidateEvaluations?: number;
  /** Dead branches by reason. */
  pruneCounts?: SolverPruneCounts;
  /** Per-semester wall-clock and node counts. */
  semesterTimings?: SolverSemesterTiming[];
  /** Wall-clock spent enumerating/testing elective shared-window patterns. */
  electiveSearchMs?: number;
  /** Why the search stopped, when it stopped early. */
  timeoutReason?: string | null;
  /** Explanation of the most recent dead end (diagnostics only). */
  lastDeadEnd?: string[];
  /** Unit and reason of the most recent scoped forward-check prune. */
  lastPrune?: { unit: string; reason: string } | null;
  /** Per-attempt diagnostics for bounded multi-start search + fallback. */
  attemptDiagnostics?: SolverAttemptDiagnostic[];
  /** Index of the winning attempt in attemptDiagnostics (null if failed). */
  selectedAttemptIndex?: number | null;
  /** Exact 32-bit seed used by the winning attempt (null if deterministic fallback). */
  selectedSeed?: number | null;
}

export type SolverResult =
  | { ok: true; schedules: PlacedSchedule[]; diagnostics: SolverDiagnostics }
  | { ok: false; failureReport: string; diagnostics: SolverDiagnostics };

// ---------------------------------------------------------------------------
// Solver configuration (limits mirror the Java constants).
// ---------------------------------------------------------------------------

export interface SolverConfig {
  /** Max wall-clock ms for the entire generation (all semesters). Default 120_000. */
  generationMaxTimeMs?: number;
  /** Max wall-clock ms per semester. Default 60_000. */
  semesterMaxTimeMs?: number;
  /** Max backtracking nodes per solver attempt. Default 300_000. */
  maxNodesPerAttempt?: number;
  /** Max randomized restart attempts per elective combination. Default 2. */
  maxSolveAttempts?: number;
  /** Max elective-group combinations per semester. Default 200. */
  maxElectiveCombinationAttempts?: number;
  /** Soft consecutive-preservation weight. Default 5. */
  consecutivePreservationWeight?: number;
  /**
   * Maximum number of combined lectures that may run in the SAME (day, period)
   * across the WHOLE generation. A combined lecture (two or more sections
   * sharing one delivery) is taught in a theatre, so the number of active
   * theatres is the physical limit. Default: unlimited (`Infinity`), which
   * keeps the pure solver tests unchanged; the live dispatcher passes the real
   * theatre count so the solver never schedules more combined lectures than
   * there are theatres.
   */
  theatreCapacity?: number;
  /**
   * Maximum number of LAB sessions that may run in the SAME (day, period)
   * across the WHOLE generation. Every LAB session requires its own physical
   * laboratory room, so the number of active LAB rooms is a hard limit.
   * Default: unlimited (`Infinity`).
   */
  labCapacity?: number;
  /** Inject clock for deterministic tests. Default Date.now. */
  clock?: () => number;
  /** Inject seeded RNG factory for deterministic tests. Default SeededRandom. */
  createRandom?: (seed: number) => Random;
  /**
   * Unsigned 32-bit generation seed (persisted on the generation session).
   * When set, enables bounded multi-start search with score-preserving
   * randomization (seeded day permutation, within-tier tie-bucket shuffling,
   * seeded MRV/elective tie-breaking) and a deterministic fallback attempt.
   */
  randomSeed?: number;
  /** Number of bounded randomized multi-start attempts before deterministic fallback. Default 3. */
  randomizedAttempts?: number;
  /** Max backtracking nodes per randomized attempt so a pathological branch aborts quickly. Default 2_000. */
  randomizedAttemptMaxNodes?: number;
  /**
   * Optional reference schedules (e.g., published baseline or recent completed drafts)
   * used solely for soft structural-novelty scoring among valid multi-start candidates.
   */
  referenceSchedules?: PlacedSchedule[][];
  /**
   * PHASE 29 — Enforce strict structural novelty (>= noveltyThresholdPercent
   * day/period distance and unique structural identity) against `noveltyHistory`
   * during bounded multi-attempt search. Never silently accepts a duplicate
   * fallback; fails explicitly with `novelty_unavailable` or
   * `search_budget_exhausted` when budget is exhausted.
   */
  enforceNovelty?: boolean;
  /** Minimum required structural day/period distance percent when `enforceNovelty` is true. Default 20. */
  noveltyThresholdPercent?: number;
  /** Deduplicated comparable historical schedules for strict novelty enforcement. */
  noveltyHistory?: PlacedSchedule[][];
  /** Bounded attempt budget when `enforceNovelty` is true. Default 16 (at 1,000 nodes/attempt). */
  noveltyMaxAttempts?: number;
  /** Optional logger. */
  onLog?: (msg: string) => void;
}

export interface Random {
  nextDouble(): number;
}

const DEFAULT_DAY_ORDER: readonly number[] = [1, 2, 3, 4, 5];

const DEFAULT_CONFIG: Required<
  Omit<SolverConfig, 'randomSeed' | 'referenceSchedules' | 'noveltyHistory'>
> & {
  randomSeed: number | undefined;
  referenceSchedules: PlacedSchedule[][] | undefined;
  noveltyHistory: PlacedSchedule[][] | undefined;
} = {
  generationMaxTimeMs: 120_000,
  semesterMaxTimeMs: 60_000,
  maxNodesPerAttempt: 300_000,
  maxSolveAttempts: 2,
  maxElectiveCombinationAttempts: 200,
  consecutivePreservationWeight: 5,
  theatreCapacity: Number.POSITIVE_INFINITY,
  labCapacity: Number.POSITIVE_INFINITY,
  clock: () => Date.now(),
  createRandom: (seed: number) => new SeededRandom(seed),
  randomSeed: undefined,
  randomizedAttempts: 3,
  randomizedAttemptMaxNodes: 1_000,
  referenceSchedules: undefined,
  enforceNovelty: false,
  noveltyThresholdPercent: 20,
  noveltyHistory: undefined,
  noveltyMaxAttempts: 16,
  onLog: () => undefined,
};

// ============================================================================
// Seeded RNG (deterministic, given a seed). Stable across runs for a fixed seed
// — sufficient for reproducible tests and the 25% option perturbation heuristic.
// ============================================================================

export class SeededRandom implements Random {
  private seed: number;
  constructor(seed: number) {
    this.seed = seed >>> 0;
  }
  nextDouble(): number {
    this.seed = (this.seed * 1664525 + 1013904223) >>> 0;
    return (this.seed >>> 0) / 0x100000000;
  }
}

// ============================================================================
// Conflict grid (port of TimetableGenerationService.ConflictGrid).
// Uses flat composite string keys to keep TypeScript inference simple.
// ============================================================================

interface SectionOcc {
  mask: number;
  start: number;
  end: number;
  groupKey: string | null;
}

interface GroupWindow {
  ownerKey: string;
  day: number;
  start: number;
  end: number;
}

/**
 * A single staff booking owned by one delivery (a placed unit or, during
 * value-ordering, a temporary probe). Claims are reference-counted per
 * (staff, day, period) by their signature, so removing one delivery can never
 * erase another delivery's occupancy for the same lecturer/time.
 */
interface StaffClaim {
  staffId: string;
  day: number;
  start: number;
  end: number;
  /** Elective group key for an elective unit; null for required/combined. */
  groupKey: string | null;
  /** Single section that owns the claim; null for multi-section/combined. */
  sectionKey: string | null;
  /** LECTURE / LAB / other meeting type of the owning unit. */
  meetingType: string | null;
  /**
   * Non-null for a descriptor reservation. A reservation blocks every unit
   * outside its elective group, but is transparent to the group's own member
   * units (they are checked against each other's real claims when placed).
   */
  descriptorGroupKey: string | null;
  /**
   * True only for a real claim that may participate in the approved elective
   * co-location exception. Required, combined and LAB claims are never
   * co-location eligible; descriptor reservations are not real claims.
   */
  coLocationAllowed: boolean;
}

export class ConflictGrid {
  // staffOcc: "${staffId}|${day}" -> 6-bit mask (P1=bit0 .. P6=bit5).
  // Derived aggregate of staffClaims; kept for the cheap feasibility check.
  private readonly staffOcc = new Map<string, number>();
  // sectionOcc: "${semesterId}|${sectionId}|${day}" -> Map<object, SectionOcc>.
  private readonly sectionOcc = new Map<string, Map<object, SectionOcc>>();
  // staffClaims: "${staffId}|${day}|${period}" -> Map<claimSignature, refCount>.
  private readonly staffClaims = new Map<string, Map<string, number>>();
  // Immutable metadata for each claim signature.
  private readonly staffClaimMeta = new Map<string, StaffClaim>();
  // groupWindow: "${semesterId}|${sectionId}|${electiveGroup}|${occurrence}" -> GroupWindow.
  private readonly groupWindow = new Map<string, GroupWindow>();
  // combinedOcc: "${day}|${period}" -> number of placed combined lectures.
  // A combined lecture needs a theatre, so this counter enforces the physical
  // theatre limit across the WHOLE generation (all semesters share one room
  // inventory, exactly like the staff/section occupancy above).
  private readonly combinedOcc = new Map<string, number>();
  /** Maximum concurrent combined lectures; Infinity = unlimited. */
  private readonly theatreCapacity: number;
  // labOcc: "${day}|${period}" -> number of placed LAB sessions.
  // Every LAB session requires its own physical laboratory room, so this
  // counter enforces the physical LAB room limit across the WHOLE generation.
  private readonly labOcc = new Map<string, number>();
  /** Maximum concurrent LAB sessions; Infinity = unlimited. */
  private readonly labCapacity: number;
  /** Number of canPlace() conflict evaluations (diagnostics only). */
  canPlaceCallCount = 0;

  constructor(
    theatreCapacity: number = Number.POSITIVE_INFINITY,
    labCapacity: number = Number.POSITIVE_INFINITY,
  ) {
    this.theatreCapacity = Number.isFinite(theatreCapacity) && theatreCapacity > 0
      ? Math.floor(theatreCapacity)
      : Number.POSITIVE_INFINITY;
    this.labCapacity = Number.isFinite(labCapacity) && labCapacity > 0
      ? Math.floor(labCapacity)
      : Number.POSITIVE_INFINITY;
  }

  static periodMask(startOrder: number, endOrder: number): number {
    let mask = 0;
    for (let p = startOrder; p <= endOrder; p++) mask |= 1 << (p - 1);
    return mask;
  }

  static dayMask(staffOcc: Map<string, number>, staffId: string, day: number): number {
    return staffOcc.get(`${staffId}|${day}`) ?? 0;
  }

  static orDay(staffOcc: Map<string, number>, staffId: string, day: number, mask: number): void {
    const key = `${staffId}|${day}`;
    staffOcc.set(key, (staffOcc.get(key) ?? 0) | mask);
  }

  static andNotDay(staffOcc: Map<string, number>, staffId: string, day: number, mask: number): void {
    const key = `${staffId}|${day}`;
    const next = (staffOcc.get(key) ?? 0) & ~mask;
    if (next === 0) staffOcc.delete(key);
    else staffOcc.set(key, next);
  }

  private static claimSignature(claim: StaffClaim): string {
    return [
      claim.staffId,
      claim.day,
      claim.start,
      claim.end,
      claim.groupKey ?? '',
      claim.sectionKey ?? '',
      claim.meetingType ?? '',
      claim.descriptorGroupKey ?? '',
    ].join('|');
  }

  /**
   * Add one ref-counted staff claim for every period in the booking window.
   * The same signature may be added more than once (for example the same
   * lecturer teaching two approved elective courses in one window); the count
   * keeps the occupancy alive until every owner has removed its claim.
   */
  private addStaffClaim(claim: StaffClaim): void {
    const signature = ConflictGrid.claimSignature(claim);
    this.staffClaimMeta.set(signature, claim);
    for (let p = claim.start; p <= claim.end; p++) {
      const key = `${claim.staffId}|${claim.day}|${p}`;
      const counts = this.staffClaims.get(key) ?? new Map<string, number>();
      counts.set(signature, (counts.get(signature) ?? 0) + 1);
      this.staffClaims.set(key, counts);
    }
    ConflictGrid.orDay(
      this.staffOcc,
      claim.staffId,
      claim.day,
      ConflictGrid.periodMask(claim.start, claim.end),
    );
  }

  /**
   * Remove exactly the claim added by one delivery. A period is cleared only
   * when no other claim (of any signature) still occupies it. This is the
   * owner/refcount property that the old unconditional bit-clear violated.
   */
  private removeStaffClaim(claim: StaffClaim): void {
    const signature = ConflictGrid.claimSignature(claim);
    for (let p = claim.start; p <= claim.end; p++) {
      const key = `${claim.staffId}|${claim.day}|${p}`;
      const counts = this.staffClaims.get(key);
      if (!counts) continue;
      const count = counts.get(signature) ?? 0;
      if (count <= 1) counts.delete(signature);
      else counts.set(signature, count - 1);
      if (counts.size === 0) {
        this.staffClaims.delete(key);
        ConflictGrid.andNotDay(this.staffOcc, claim.staffId, claim.day, 1 << (p - 1));
      }
    }
    // Keep staffClaimMeta: signatures are bounded by the (staff, day, window,
    // group, section, meetingType) shape space, not by the number of probes.
  }

  /** Distinct claims occupying one (staff, day, period). */
  private staffClaimsAt(staffId: string, day: number, period: number): StaffClaim[] {
    const counts = this.staffClaims.get(`${staffId}|${day}|${period}`);
    if (!counts || counts.size === 0) return [];
    const claims: StaffClaim[] = [];
    for (const signature of counts.keys()) {
      const claim = this.staffClaimMeta.get(signature);
      if (claim) claims.push(claim);
    }
    return claims;
  }

  /**
   * Can the unit occupy (day, startOrder..endOrder) given current occupancy?
   *
   * Hard rule: a lecturer may occupy a slot at most once. The ONLY exception is
   * the approved same-section elective co-location: every existing claim in
   * the window must be a LECTURE elective claim for the exact same section,
   * exact same elective group and exact same day/start/end window. Required,
   * combined and LAB claims always block, as does any claim from another
   * section/group/window.
   */
  canPlace(
    staffIds: Set<string>,
    sectionIds: Set<string>,
    semesterId: string | null,
    day: number,
    startOrder: number,
    endOrder: number,
    electiveGroup: string | null,
    meetingType: string | null = null,
    requiredLabSlots: number = 1,
  ): boolean {
    this.canPlaceCallCount++;
    const mask = ConflictGrid.periodMask(startOrder, endOrder);
    // Theatre capacity: a combined lecture (two or more sections sharing one
    // delivery, not a LAB) is taught in a theatre. The number of active
    // theatres is therefore a hard limit on how many combined lectures may run
    // in the same (day, period) — across every semester of the generation,
    // because all semesters share one physical room inventory.
    if (
      this.theatreCapacity !== Number.POSITIVE_INFINITY &&
      sectionIds.size > 1 &&
      meetingType !== 'LAB'
    ) {
      for (let p = startOrder; p <= endOrder; p++) {
        const used = this.combinedOcc.get(`${day}|${p}`) ?? 0;
        if (used >= this.theatreCapacity) return false;
      }
    }
    // LAB capacity: every LAB session (required or elective) needs its own
    // physical laboratory room across the whole generation.
    if (
      this.labCapacity !== Number.POSITIVE_INFINITY &&
      meetingType === 'LAB'
    ) {
      for (let p = startOrder; p <= endOrder; p++) {
        const used = this.labOcc.get(`${day}|${p}`) ?? 0;
        if (used + requiredLabSlots > this.labCapacity) return false;
      }
    }
    const candidateSectionKey =
      sectionIds.size === 1 ? [...sectionIds][0] : null;
    const candidateAllowsCoLocation =
      electiveGroup !== null &&
      candidateSectionKey !== null &&
      meetingType !== 'LAB';
    const candidateDescriptorGroupKey =
      electiveGroup !== null && candidateSectionKey !== null && semesterId !== null
        ? electiveGroup
        : null;

    for (const id of staffIds) {
      for (let p = startOrder; p <= endOrder; p++) {
        for (const claim of this.staffClaimsAt(id, day, p)) {
          if (claim.descriptorGroupKey !== null) {
            // A descriptor reservation blocks everyone outside its own
            // elective group. Its own member units are checked against each
            // other's real claims when they are actually placed.
            if (candidateDescriptorGroupKey === claim.descriptorGroupKey) continue;
            return false;
          }
          const sameOrNestedStaffWindow =
            (claim.start === startOrder && claim.end === endOrder) ||
            (startOrder >= claim.start && endOrder <= claim.end) ||
            (claim.start >= startOrder && claim.end <= endOrder);
          if (
            candidateAllowsCoLocation &&
            claim.coLocationAllowed &&
            claim.groupKey === electiveGroup &&
            claim.sectionKey === candidateSectionKey &&
            sameOrNestedStaffWindow
          ) {
            continue;
          }
          return false;
        }
      }
    }

    if (semesterId !== null) {
      for (const id of sectionIds) {
        const occMap = this.sectionOcc.get(`${semesterId}|${id}|${day}`);
        if (!occMap) continue;
        for (const o of occMap.values()) {
          if ((o.mask & mask) === 0) continue;
          const sameOrNestedWindow =
            (o.start === startOrder && o.end === endOrder) ||
            (startOrder >= o.start && endOrder <= o.end) ||
            (o.start >= startOrder && o.end <= endOrder);
          if (
            electiveGroup === null ||
            o.groupKey === null ||
            electiveGroup !== o.groupKey ||
            !sameOrNestedWindow
          ) {
            return false;
          }
        }
      }
    }
    return true;
  }

  forcedWindow(
    electiveGroup: string,
    sectionId: string,
    semesterId: string | null,
    occurrence: number,
  ): [number, number, number] | null {
    if (semesterId === null) return null;
    const w = this.groupWindow.get(`${semesterId}|${sectionId}|${electiveGroup}|${occurrence}`);
    return w ? [w.day, w.start, w.end] : null;
  }

  place(
    staffIds: Set<string>,
    sectionIds: Set<string>,
    semesterId: string | null,
    day: number,
    startOrder: number,
    endOrder: number,
    electiveGroup: string | null,
    unitKey: object,
    occurrence: number,
    meetingType: string | null = null,
  ): void {
    const mask = ConflictGrid.periodMask(startOrder, endOrder);
    const sectionKey = sectionIds.size === 1 ? [...sectionIds][0] : null;
    const coLocationAllowed =
      electiveGroup !== null && sectionKey !== null && meetingType !== 'LAB';
    // Theatre accounting — see canPlace(). LAB rows never consume a theatre.
    const consumesTheatre =
      this.theatreCapacity !== Number.POSITIVE_INFINITY &&
      sectionIds.size > 1 &&
      meetingType !== 'LAB';
    if (consumesTheatre) {
      for (let p = startOrder; p <= endOrder; p++) {
        const key = `${day}|${p}`;
        this.combinedOcc.set(key, (this.combinedOcc.get(key) ?? 0) + 1);
      }
    }
    // LAB accounting — see canPlace().
    if (this.labCapacity !== Number.POSITIVE_INFINITY && meetingType === 'LAB') {
      for (let p = startOrder; p <= endOrder; p++) {
        const key = `${day}|${p}`;
        this.labOcc.set(key, (this.labOcc.get(key) ?? 0) + 1);
      }
    }
    for (const id of staffIds) {
      this.addStaffClaim({
        staffId: id,
        day,
        start: startOrder,
        end: endOrder,
        groupKey: electiveGroup,
        sectionKey,
        meetingType,
        descriptorGroupKey: null,
        coLocationAllowed,
      });
    }

    if (semesterId !== null) {
      const secKeyBase = `${semesterId}`;
      for (const id of sectionIds) {
        const dayKey = `${secKeyBase}|${id}|${day}`;
        const occs = this.sectionOcc.get(dayKey) ?? new Map<object, SectionOcc>();
        occs.set(unitKey, { mask, start: startOrder, end: endOrder, groupKey: electiveGroup });
        this.sectionOcc.set(dayKey, occs);

        if (electiveGroup !== null) {
          const gwKey = `${secKeyBase}|${id}|${electiveGroup}|${occurrence}`;
          if (!this.groupWindow.has(gwKey)) {
            const owner = staffIds.size > 0 ? [...staffIds][0] : `owner-${Math.random().toString(36).slice(2)}`;
            this.groupWindow.set(gwKey, { ownerKey: owner, day, start: startOrder, end: endOrder });
          }
        }
      }
    }
  }

  remove(
    staffIds: Set<string>,
    sectionIds: Set<string>,
    semesterId: string | null,
    day: number,
    startOrder: number,
    endOrder: number,
    electiveGroup: string | null,
    unitKey: object,
    occurrence: number,
    meetingType: string | null = null,
  ): void {
    const sectionKey = sectionIds.size === 1 ? [...sectionIds][0] : null;
    // Theatre accounting — mirrors place(). LAB rows never consume a theatre.
    const consumesTheatre =
      this.theatreCapacity !== Number.POSITIVE_INFINITY &&
      sectionIds.size > 1 &&
      meetingType !== 'LAB';
    if (consumesTheatre) {
      for (let p = startOrder; p <= endOrder; p++) {
        const key = `${day}|${p}`;
        const next = (this.combinedOcc.get(key) ?? 0) - 1;
        if (next <= 0) this.combinedOcc.delete(key);
        else this.combinedOcc.set(key, next);
      }
    }
    // LAB accounting — mirrors place().
    if (this.labCapacity !== Number.POSITIVE_INFINITY && meetingType === 'LAB') {
      for (let p = startOrder; p <= endOrder; p++) {
        const key = `${day}|${p}`;
        const next = (this.labOcc.get(key) ?? 0) - 1;
        if (next <= 0) this.labOcc.delete(key);
        else this.labOcc.set(key, next);
      }
    }
    for (const id of staffIds) {
      this.removeStaffClaim({
        staffId: id,
        day,
        start: startOrder,
        end: endOrder,
        groupKey: electiveGroup,
        sectionKey,
        meetingType,
        descriptorGroupKey: null,
        coLocationAllowed:
          electiveGroup !== null && sectionKey !== null && meetingType !== 'LAB',
      });
    }

    if (semesterId !== null) {
      const secKeyBase = `${semesterId}`;
      for (const id of sectionIds) {
        const dayKey = `${secKeyBase}|${id}|${day}`;
        const occs = this.sectionOcc.get(dayKey);
        if (!occs) continue;
        occs.delete(unitKey);
        if (electiveGroup !== null) {
          let survivor = false;
          for (const o of occs.values()) {
            if (o.groupKey === electiveGroup && o.start === startOrder && o.end === endOrder) {
              survivor = true;
              break;
            }
          }
          if (!survivor) {
            this.groupWindow.delete(`${secKeyBase}|${id}|${electiveGroup}|${occurrence}`);
          }
        }
        if (occs.size === 0) {
          this.sectionOcc.delete(dayKey);
        }
      }
    }
  }

  placeElectiveGroup(
    staffIds: Set<string>,
    sectionId: string,
    semesterId: string | null,
    electiveGroup: string,
    memberKeys: object[],
    memberPPS: number[],
    memberStaffIds: Set<string>[],
    memberMeetingTypes: (string | null)[],
    windows: { day: number; startOrder: number; endOrder: number }[],
  ): void {
    // The descriptor reserves both the group's section windows and its staff
    // windows. The staff reservations are group-owned: they block every unit
    // outside the group (notably required courses in other sections) but are
    // transparent to the group's own member units, whose real claims are
    // checked against each other when they are actually placed.
    let occurrence = 1;
    for (const w of windows) {
      const mask = ConflictGrid.periodMask(w.startOrder, w.endOrder);
      for (let i = 0; i < memberKeys.length; i++) {
        if (w.endOrder - w.startOrder + 1 !== memberPPS[i]) continue;
        for (const sid of memberStaffIds[i]) {
          this.addStaffClaim({
            staffId: sid,
            day: w.day,
            start: w.startOrder,
            end: w.endOrder,
            groupKey: electiveGroup,
            sectionKey: sectionId,
            meetingType: memberMeetingTypes[i] ?? null,
            descriptorGroupKey: electiveGroup,
            coLocationAllowed: false,
          });
        }
      }

      if (semesterId !== null) {
        const dayKey = `${semesterId}|${sectionId}|${w.day}`;
        const occs = this.sectionOcc.get(dayKey) ?? new Map<object, SectionOcc>();
        for (let i = 0; i < memberKeys.length; i++) {
          const pps = memberPPS[i];
          if (w.endOrder - w.startOrder + 1 !== pps) continue;
          occs.set(memberKeys[i], { mask, start: w.startOrder, end: w.endOrder, groupKey: electiveGroup });
        }
        this.sectionOcc.set(dayKey, occs);

        const gwKey = `${semesterId}|${sectionId}|${electiveGroup}|${occurrence}`;
        if (!this.groupWindow.has(gwKey)) {
          const owner = staffIds.size > 0 ? [...staffIds][0] : `owner-${Math.random().toString(36).slice(2)}`;
          this.groupWindow.set(gwKey, { ownerKey: owner, day: w.day, start: w.startOrder, end: w.endOrder });
        }
      }
      occurrence++;
    }
  }

  removeElectiveGroup(
    staffIds: Set<string>,
    sectionId: string,
    semesterId: string | null,
    electiveGroup: string,
    memberKeys: object[],
    memberPPS: number[],
    memberStaffIds: Set<string>[],
    memberMeetingTypes: (string | null)[],
    windows: { day: number; startOrder: number; endOrder: number }[],
  ): void {
    void staffIds;
    let occurrence = 1;
    for (const w of windows) {
      for (let i = 0; i < memberKeys.length; i++) {
        if (w.endOrder - w.startOrder + 1 !== memberPPS[i]) continue;
        for (const sid of memberStaffIds[i]) {
          this.removeStaffClaim({
            staffId: sid,
            day: w.day,
            start: w.startOrder,
            end: w.endOrder,
            groupKey: electiveGroup,
            sectionKey: sectionId,
            meetingType: memberMeetingTypes[i] ?? null,
            descriptorGroupKey: electiveGroup,
            coLocationAllowed: false,
          });
        }
      }

      if (semesterId !== null) {
        const dayKey = `${semesterId}|${sectionId}|${w.day}`;
        const occs = this.sectionOcc.get(dayKey);
        if (occs) {
          for (const key of memberKeys) occs.delete(key);
          if (occs.size === 0) this.sectionOcc.delete(dayKey);
        }
        this.groupWindow.delete(`${semesterId}|${sectionId}|${electiveGroup}|${occurrence}`);
      }
      occurrence++;
    }
  }

  getFrozenStaffCount(): number {
    const staffWithOccupancy = new Set<string>();
    for (const key of this.staffOcc.keys()) {
      const mask = this.staffOcc.get(key) ?? 0;
      if (mask !== 0) staffWithOccupancy.add(key.split('|')[0]);
    }
    return staffWithOccupancy.size;
  }

  getFrozenSectionCount(): number {
    const sectionDaysWithOccupancy = new Set<string>();
    for (const key of this.sectionOcc.keys()) {
      const parts = key.split('|');
      const occs = this.sectionOcc.get(key) ?? new Map();
      if (occs.size > 0) sectionDaysWithOccupancy.add(`${parts[0]}|${parts[1]}`);
    }
    return sectionDaysWithOccupancy.size;
  }

  /** Expose staff occupancy map for the cheap feasibility check (read-only). */
  staffOccMap(): Map<string, number> {
    return this.staffOcc;
  }

  /** Expose section occupancy for a (semester, section, day). */
  sectionOccs(semesterId: string, sectionId: string, day: number): Map<object, SectionOcc> | undefined {
    return this.sectionOcc.get(`${semesterId}|${sectionId}|${day}`);
  }
}

// ============================================================================
// Scheduling unit (port of TimetableGenerationService.SchedulingUnit).
// ============================================================================

export interface SchedulingUnitInput {
  label: string;
  assignment: TeachingAssignmentRef | null;
  group: GroupRef | null;
  staffIds: Set<string>;
  /**
   * Display name of the lecturer(s) teaching this unit. For a combined
   * (teaching-group) unit this is the member lecturers' names, mirroring the
   * Java `buildSchedule`, which stored the lecturer name on group rows — the
   * legacy (Java-origin) schedule data carries the lecturer name on 79/79
   * group-owned rows and the course code on none.
   */
  staffName: string;
  sectionIds: Set<string>;
  sessionsPerWeek: number;
  periodsPerSession: number;
  priority: number;
  structuralPriority: number;
  semesterId: string | null;
  electiveGroup: string | null;
  anchorSectionId: string | null;
  anchorSectionName: string;
  sectionNamesLabel: string;
  meetingType: MeetingType | null;
}

export class SchedulingUnit {
  readonly label: string;
  readonly assignment: TeachingAssignmentRef | null;
  readonly group: GroupRef | null;
  readonly staffIds: Set<string>;
  readonly staffName: string;
  readonly sectionIds: Set<string>;
  readonly sessionsPerWeek: number;
  readonly periodsPerSession: number;
  readonly priority: number;
  readonly structuralPriority: number;
  readonly semesterId: string | null;
  readonly electiveGroup: string | null;
  readonly anchorSectionId: string | null;
  readonly anchorSectionName: string;
  readonly sectionNamesLabel: string;
  readonly meetingType: MeetingType | null;

  constructor(input: SchedulingUnitInput) {
    this.label = input.label;
    this.assignment = input.assignment;
    this.group = input.group;
    this.staffIds = input.staffIds;
    this.staffName = input.staffName;
    this.sectionIds = input.sectionIds;
    this.sessionsPerWeek = input.sessionsPerWeek;
    this.periodsPerSession = input.periodsPerSession;
    this.priority = input.priority;
    this.structuralPriority = input.structuralPriority;
    this.semesterId = input.semesterId;
    this.electiveGroup = input.electiveGroup;
    this.anchorSectionId = input.anchorSectionId;
    this.anchorSectionName = input.anchorSectionName;
    this.sectionNamesLabel = input.sectionNamesLabel;
    this.meetingType = input.meetingType;
  }

  isElective(): boolean {
    return this.electiveGroup !== null;
  }

  isCombined(): boolean {
    return this.group !== null;
  }
}

export interface PlacementOption {
  day: number;
  startIdx: number;
  endIdx: number;
  startOrder: number;
  endOrder: number;
}

export interface TimeWindow {
  day: number;
  startOrder: number;
  endOrder: number;
}

export interface ElectiveGroupDescriptor {
  key: string;
  semesterId: string;
  sectionId: string;
  electiveGroup: string;
  allStaffIds: Set<string>;
  groupUnits: SchedulingUnit[];
  memberKeys: object[];
  memberPPS: number[];
  memberStaffIds: Set<string>[];
  memberMeetingTypes: (string | null)[];
  pps: number;
  validCandidates: TimeWindow[][];
  committedIndex: number;
}

// ============================================================================
// Solver context (limits, deadlines, counters).
// ============================================================================

class SolverContext {
  readonly generationDeadlineMs: number;
  readonly semesterDeadlineMs: number;
  readonly startTimeMs: number;
  electiveCombos = 0;
  totalSolveAttempts = 0;
  totalNodes = 0;
  forwardCheckPrunes = 0;
  candidatesSkipped = 0;
  timeoutReason: string | null = null;

  constructor(generationDeadlineMs: number, startTimeMs: number, semesterMaxTimeMs: number) {
    this.generationDeadlineMs = generationDeadlineMs;
    this.startTimeMs = startTimeMs;
    this.semesterDeadlineMs = Math.min(
      generationDeadlineMs,
      startTimeMs + semesterMaxTimeMs,
    );
  }

  elapsedMs(now: () => number): number {
    return now() - this.startTimeMs;
  }

  isTimeUp(now: () => number): boolean {
    return now() >= this.semesterDeadlineMs || now() >= this.generationDeadlineMs;
  }

  /** Record why the search stopped early (diagnostics only). */
  markTimeout(reason: string): void {
    this.timeoutReason = reason;
  }
}

// Lightweight diagnostics mirror (no Spring logger).
class SolverDiag {
  nodesExplored = 0;
  depthMax = 0;
  gvpCalls = 0;
  canPlaceCalls = 0;
  cacheHits = 0;
  cacheMisses = 0;
  candidateEvaluations = 0;
  mrvCalls = 0;
  mrvUnitsScanned = 0;
  anchorPhase = false;
  placements = 0;
  backtracks = 0;
  forwardCheckPrunes = 0;
  electiveSearchMs = 0;
  timeoutReason: string | null = null;
  semesterTimings: SolverSemesterTiming[] = [];
  /** Explanation of the most recent dead end (kept out of the failure report). */
  lastDeadEnd: string[] = [];
  /** Unit and reason of the most recent scoped forward-check prune. */
  lastPrune: { unit: string; reason: string } | null = null;
  pruneCounts: SolverPruneCounts = {
    noOptions: 0,
    forwardCheckDays: 0,
    forwardCheckPeriods: 0,
    forwardCheckNoPlacement: 0,
    electiveCrossSection: 0,
    electiveNoPattern: 0,
    capacity: 0,
    nodeLimit: 0,
    timeLimit: 0,
  };

  reset(): void {
    this.nodesExplored = 0;
    this.depthMax = 0;
    this.gvpCalls = 0;
    this.canPlaceCalls = 0;
    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.candidateEvaluations = 0;
    this.mrvCalls = 0;
    this.mrvUnitsScanned = 0;
    this.anchorPhase = false;
    this.placements = 0;
    this.backtracks = 0;
    this.forwardCheckPrunes = 0;
    this.lastDeadEnd = [];
    this.lastPrune = null;
    // `pruneCounts`, `semesterTimings` and `electiveSearchMs` accumulate across
    // attempts on purpose: they describe the whole generation, not one attempt.
  }
}

// ============================================================================
// Validation helpers
// ============================================================================

export function extractCurriculumSemester(courseCode: string | null | undefined): number | null {
  if (!courseCode) return null;
  const dashIdx = courseCode.lastIndexOf('-');
  if (dashIdx < 0 || dashIdx + 3 >= courseCode.length) return null;
  const numeric = courseCode.substring(dashIdx + 1);
  if (numeric.length < 2) return null;
  const c0 = numeric.charAt(0);
  const c1 = numeric.charAt(1);
  if (!isDigit(c0) || !isDigit(c1)) return null;
  const d0 = c0.charCodeAt(0) - 48;
  const d1 = c1.charCodeAt(0) - 48;
  if (d0 < 1 || d0 > 4 || d1 < 1 || d1 > 2) return null;
  return (d0 - 1) * 2 + d1;
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function validateCourseSemesterCode(course: CourseRef): string | null {
  const expectedSem = extractCurriculumSemester(course.courseCode);
  if (expectedSem === null) return null;
  const sem = course.semesterNo != null ? course.semesterNo : null;
  if (sem !== null && sem !== expectedSem) {
    return `course code ${course.courseCode} implies Semester ${expectedSem} but course is assigned to Semester ${sem}`;
  }
  return null;
}

function validateCourseGenerationScope(
  course: CourseRef,
  scope: Map<string, Set<string>>,
): string | null {
  const expectedSem = extractCurriculumSemester(course.courseCode);
  if (expectedSem === null) return null;
  if (course.semesterId === null || course.semesterId === undefined) return null;
  if (!scope.has(course.semesterId)) {
    return `course code ${course.courseCode} belongs to Semester ${expectedSem} but generation scope does not include Semester ${course.semesterNo ?? '?'}`;
  }
  return null;
}

function validateCsCtSeparation(assignment: TeachingAssignmentRef): string | null {
  const code = assignment.course.courseCode;
  if (!code) return null;
  const semNo = assignment.course.semesterNo;
  if (semNo === null || semNo === undefined || semNo < 3) return null;
  const sectionName = assignment.section.sectionName;
  const isCT = code.startsWith('CT');
  const isCS = code.startsWith('CS') && !code.startsWith('CST');
  if (isCT && sectionName !== 'CT') {
    return `CT course ${code} must be assigned to CT section, not ${sectionName}`;
  }
  if (isCS && sectionName === 'CT') {
    return `CS course ${code} must not be assigned to CT section`;
  }
  return null;
}

function validateLecturerOwnership(assignment: TeachingAssignmentRef): string | null {
  const staffUnitId = assignment.staff.unitId ?? null;
  const courseUnitId = assignment.course.unitId ?? null;
  if (staffUnitId !== null && courseUnitId !== null && staffUnitId !== courseUnitId) {
    return `lecturer ${assignment.staff.staffName} belongs to ${assignment.staff.unitName ?? '?'} but course ${assignment.course.courseCode} belongs to ${assignment.course.unitName ?? '?'}`;
  }
  return null;
}

function inScope(
  assignment: TeachingAssignmentRef,
  scope: Map<string, Set<string>>,
): boolean {
  if (scope.size === 0) return true;
  const semId = assignment.course.semesterId ?? null;
  if (semId === null || !scope.has(semId)) return false;
  const sections = scope.get(semId);
  return sections == null || sections.size === 0 || sections.has(assignment.sectionId);
}

function groupSemesterInScope(
  member: TeachingAssignmentGroupMemberRef,
  scope: Map<string, Set<string>>,
): boolean {
  if (scope.size === 0) return true;
  const semId = member.group.course.semesterId ?? null;
  return semId !== null && scope.has(semId);
}

function describe(assignment: TeachingAssignmentRef): string {
  const semNo = assignment.course.semesterNo ?? null;
  return `Semester ${semNo ?? '?'} / Section ${assignment.section.sectionName} / ${assignment.course.courseCode}`;
}

function describeGroup(members: TeachingAssignmentGroupMemberRef[]): string {
  const group = members[0].group;
  const semNo = group.course.semesterNo ?? null;
  const names = [...members]
    .map((m) => m.assignment.section.sectionName)
    .sort()
    .join(' + ');
  return `Semester ${semNo ?? '?'} / Sections ${names} / ${group.course.courseCode}`;
}

// ============================================================================
// Structural priority (classifyCourseShape)
// ============================================================================

function classifyCourseShape(reqs: CourseMeetingRequirementRef[]): number {
  let onePeriodSessions = 0;
  let twoPeriodSessions = 0;
  let has2x1 = false;
  let has1x2 = false;
  let allOnePeriod = true;
  for (const r of reqs) {
    const spw = r.sessionsPerWeek;
    const pps = r.periodsPerSession;
    if (pps === 1) {
      onePeriodSessions += spw;
      if (spw === 2) has2x1 = true;
    } else {
      allOnePeriod = false;
      if (pps === 2) {
        twoPeriodSessions += spw;
        if (spw === 1) has1x2 = true;
      }
    }
  }
  if (allOnePeriod && onePeriodSessions >= 4) return 1;
  if (has2x1 && has1x2) return 2;
  if (twoPeriodSessions >= 2) return 3;
  return 4;
}

// ============================================================================
// Build scheduling units (port of buildSchedulingUnits)
// ============================================================================

function buildSchedulingUnits(
  singletons: TeachingAssignmentRef[],
  membersByGroup: Map<string, TeachingAssignmentGroupMemberRef[]>,
  requirementsByCourse: Map<string, CourseMeetingRequirementRef[]>,
  scope: Map<string, Set<string>>,
): SchedulingUnit[] {
  const units: SchedulingUnit[] = [];
  const priorityByCourse = new Map<string, number>();

  // Groups first (priority 0).
  for (const [, members] of membersByGroup) {
    const group = members[0].group;
    const course = group.course;
    const semId = course.semesterId ?? null;
    if (scope.size > 0 && (semId === null || !scope.has(semId))) continue;

    const staffIds = new Set<string>();
    const sectionIds = new Set<string>();
    for (const m of members) {
      if (!inScope(m.assignment, scope)) continue;
      staffIds.add(m.assignment.staffId);
      sectionIds.add(m.assignment.sectionId);
    }
    if (sectionIds.size === 0) continue;

    const reqs = requirementsByCourse.get(course._id) ?? [];
    const structuralPriority = priorityByCourse.get(course._id) ?? classifyCourseShape(reqs);
    priorityByCourse.set(course._id, structuralPriority);

    const sortedMemberNames = [...members]
      .map((m) => m.assignment.section.sectionName)
      .sort();
    const anchorName = sortedMemberNames[0];
    const anchorSectionId = members
      .find((m) => anchorName === m.assignment.section.sectionName)
      ?.assignment.sectionId ?? null;
    const sectionNamesLabel = sortedMemberNames.join('+');
    // A combined class is taught by its member lecturer(s). The Java system
    // stored that lecturer name on the schedule row; keep that parity instead
    // of substituting the course code.
    const memberStaffNames = [
      ...new Set(
        members
          .map((m) => m.assignment.staff.staffName)
          .filter((n): n is string => typeof n === 'string' && n.length > 0),
      ),
    ].sort();

    for (const req of reqs) {
      units.push(
        new SchedulingUnit({
          label: `${describeGroup(members)} / ${req.meetingType}`,
          assignment: null,
          group,
          staffIds,
          staffName: memberStaffNames.join(', '),
          sectionIds,
          sessionsPerWeek: req.sessionsPerWeek,
          periodsPerSession: req.periodsPerSession,
          priority: 0,
          structuralPriority,
          semesterId: semId,
          electiveGroup: null,
          anchorSectionId,
          anchorSectionName: anchorName,
          sectionNamesLabel,
          meetingType: req.meetingType,
        }),
      );
    }
  }

  // Singletons (priority 1).
  // Count elective LAB units per (semesterId, sectionId). When a section has
  // 2+ elective LABs (e.g. Sem 5 PHP/J2EE/C#), they form their own co-located
  // LAB block `${semId}|${sectionId}|LAB` so they run simultaneously in
  // distinct LAB rooms while staying on a different day from their LECTUREs.
  // When a section has only 1 elective LAB (e.g. Sem 7 CS-4115 LAB alongside
  // 2x2p lecture-only electives), keeping it in `${semId}|${sectionId}` lets
  // it share one of the section's existing 2p elective windows instead of
  // consuming an extra 2p slot.
  const electiveLabCountBySemSec = new Map<string, number>();
  for (const a of singletons) {
    if (a.course.isRequired) continue;
    const semId = a.course.semesterId ?? null;
    if (semId === null) continue;
    const reqs = requirementsByCourse.get(a.courseId) ?? [];
    for (const req of reqs) {
      if (req.meetingType === 'LAB') {
        const k = `${semId}|${a.sectionId}`;
        electiveLabCountBySemSec.set(k, (electiveLabCountBySemSec.get(k) ?? 0) + 1);
      }
    }
  }

  const priorityCache = new Map<string, number>();
  for (const a of singletons) {
    const staffIds = new Set([a.staffId]);
    const sectionIds = new Set([a.sectionId]);
    const semId = a.course.semesterId ?? null;
    const reqs = requirementsByCourse.get(a.courseId) ?? [];
    const structuralPriority =
      priorityCache.get(a.courseId) ?? classifyCourseShape(reqs);
    priorityCache.set(a.courseId, structuralPriority);

    for (const req of reqs) {
      const semSecKey = semId !== null ? `${semId}|${a.sectionId}` : null;
      const separateLabBlock =
        req.meetingType === 'LAB' &&
        semSecKey !== null &&
        (electiveLabCountBySemSec.get(semSecKey) ?? 0) >= 2;
      const electiveGroup =
        !a.course.isRequired && semSecKey !== null
          ? separateLabBlock
            ? `${semSecKey}|LAB`
            : semSecKey
          : null;
      const unitStructuralPriority =
        electiveGroup !== null
          ? 4
          : req.periodsPerSession === 1 && req.sessionsPerWeek >= 4
            ? 1
            : req.periodsPerSession >= 2
              ? 2
              : 3;
      units.push(
        new SchedulingUnit({
          label: `${describe(a)} / ${req.meetingType}`,
          assignment: a,
          group: null,
          staffIds,
          staffName: a.staff.staffName,
          sectionIds,
          sessionsPerWeek: req.sessionsPerWeek,
          periodsPerSession: req.periodsPerSession,
          priority: 1,
          structuralPriority: unitStructuralPriority,
          semesterId: semId,
          electiveGroup,
          anchorSectionId: a.sectionId,
          anchorSectionName: a.section.sectionName,
          sectionNamesLabel: a.section.sectionName,
          meetingType: req.meetingType,
        }),
      );
    }
  }

  units.sort(
    (a, b) =>
      a.priority - b.priority ||
      b.periodsPerSession - a.periodsPerSession ||
      b.sessionsPerWeek - a.sessionsPerWeek,
  );
  return units;
}

// ============================================================================
// Capacity pre-check (port of checkCapacityPreconditions)
// ============================================================================

export const MAX_SLOTS_PER_SECTION = 6 * 5; // 30 period-slots/week

export interface SectionPeriodLoad {
  sectionId: string;
  requiredPeriods: number;
  contributions: Map<string, number>;
}

/**
 * Compute the exact per-section weekly period load used by the capacity
 * pre-check. Electives are counted by their shared-window maximum so a cohort
 * is not double-charged for alternative elective courses.
 *
 * Exported so pre-solver validation (CMR fragmentation) reports the same
 * capacity arithmetic the solver enforces.
 */
export function computeSectionPeriodLoads(units: SchedulingUnit[]): Map<string, SectionPeriodLoad> {
  const periodsByCourse = new Map<object, number>();
  for (const u of units) {
    periodsByCourse.set(
      courseKey(u),
      (periodsByCourse.get(courseKey(u)) ?? 0) + u.sessionsPerWeek * u.periodsPerSession,
    );
  }

  const electiveMaxBySection = new Map<string, number>();
  const contributionBySection = new Map<string, Map<string, number>>();
  const periodsBySection = new Map<string, number>();
  const counted = new Map<object, Set<string>>();

  for (const u of units) {
    const unitPeriods = u.sessionsPerWeek * u.periodsPerSession;
    const total = periodsByCourse.get(courseKey(u)) ?? 0;
    const code = courseCodeOfUnit(u);
    for (const sectionId of u.sectionIds) {
      if (u.isElective()) {
        const firstSec = [...u.sectionIds][0];
        const key = `${firstSec}|${u.electiveGroup ?? ''}`;
        electiveMaxBySection.set(key, Math.max(electiveMaxBySection.get(key) ?? 0, unitPeriods));
        continue;
      }
      const seen = counted.get(courseKey(u)) ?? new Set<string>();
      if (seen.has(sectionId)) continue;
      seen.add(sectionId);
      counted.set(courseKey(u), seen);
      const byCode = contributionBySection.get(sectionId) ?? new Map<string, number>();
      byCode.set(code, (byCode.get(code) ?? 0) + total);
      contributionBySection.set(sectionId, byCode);
      periodsBySection.set(sectionId, (periodsBySection.get(sectionId) ?? 0) + total);
    }
  }

  for (const [key, value] of electiveMaxBySection) {
    const secId = key.split('|')[0];
    const bySec = contributionBySection.get(secId) ?? new Map<string, number>();
    bySec.set(`(elective group) ${key.split('|').slice(1).join('|')}`, value);
    contributionBySection.set(secId, bySec);
    periodsBySection.set(secId, (periodsBySection.get(secId) ?? 0) + value);
  }

  const out = new Map<string, SectionPeriodLoad>();
  for (const [sectionId, required] of periodsBySection) {
    out.set(sectionId, {
      sectionId,
      requiredPeriods: required,
      contributions: contributionBySection.get(sectionId) ?? new Map(),
    });
  }
  return out;
}

function checkCapacityPreconditions(units: SchedulingUnit[], failureReport: string[]): boolean {
  const loads = computeSectionPeriodLoads(units);
  for (const load of loads.values()) {
    if (load.requiredPeriods > MAX_SLOTS_PER_SECTION) {
      failureReport.push(
        describeCapacityOverload(
          load.sectionId,
          load.requiredPeriods,
          MAX_SLOTS_PER_SECTION,
          load.contributions,
        ),
      );
      return false;
    }
  }
  return true;
}

function courseKey(u: SchedulingUnit): object {
  return u.group ?? u.assignment!;
}

export function courseCodeOfUnit(u: SchedulingUnit): string {
  if (u.group?.course) return u.group.course.courseCode;
  return u.assignment?.course.courseCode ?? '?';
}

/**
 * Build the solver's scheduling units from a loaded `SolverInput`.
 *
 * Exported so pre-solver validators (CMR fragmentation, capacity) analyse the
 * exact same units the search will use instead of re-deriving them.
 */
export function buildUnitsForInput(input: SolverInput): SchedulingUnit[] {
  const scope: Map<string, Set<string>> = input.scope ?? new Map();
  const groupedAssignmentIds = new Set<string>();
  for (const [, members] of input.groupMembersByGroup) {
    for (const m of members) groupedAssignmentIds.add(m.assignment._id);
  }
  const singletonAssignments = input.assignments.filter((a) => !groupedAssignmentIds.has(a._id));
  return buildSchedulingUnits(
    singletonAssignments,
    input.groupMembersByGroup,
    input.requirementsByCourse,
    scope,
  );
}

function describeCapacityOverload(
  sectionId: string,
  required: number,
  maxSlots: number,
  contributions: Map<string, number>,
): string {
  const lines = [
    `Section ${sectionId} requires ${required} period-slots/week but only ${maxSlots} are available (5 days x 6 periods).`,
    `Reduce weekly periods of this cohort's curriculum by ${required - maxSlots}.`,
  ];
  const sorted = [...contributions.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  for (const [k, v] of sorted) lines.push(`  - ${k}: ${v} periods/week`);
  return lines.join('\n');
}

// ============================================================================
// Cheap feasibility pre-check (port of quickFeasibilityCheck)
// ============================================================================

/**
 * Cheap feasibility pre-check (port of quickFeasibilityCheck).
 *
 * Returns null when the semester looks feasible, otherwise a message
 * explaining why it does not (so failures stay observable).
 */
function quickFeasibilityCheck(
  semUnits: SchedulingUnit[],
  slots: TimeSlotRef[],
  grid: ConflictGrid,
): string | null {
  for (const u of semUnits) {
    if (u.isElective()) continue;
    const opts = generateValidPlacements(u, new Set<number>(), slots, grid);
    if (opts.length === 0) {
      return `No legal placement exists for ${u.label} (${u.sessionsPerWeek} session(s) x ${u.periodsPerSession} period(s)) with the current time slots.`;
    }
  }

  // Sections are scoped per semester: the same section id may exist in
  // several semesters, and each of them has its own weekly period budget.
  const electiveGroupMaxBySection = new Map<string, number>();
  for (const u of semUnits) {
    if (!u.isElective()) continue;
    for (const secId of u.sectionIds) {
      const key = `${u.semesterId ?? ''}|${secId}|${u.electiveGroup ?? ''}`;
      electiveGroupMaxBySection.set(key, Math.max(electiveGroupMaxBySection.get(key) ?? 0, u.sessionsPerWeek * u.periodsPerSession));
    }
  }
  const correctedElectivePeriods = new Map<string, number>();
  for (const [key, value] of electiveGroupMaxBySection) {
    const secKey = key.slice(0, key.lastIndexOf('|'));
    correctedElectivePeriods.set(secKey, (correctedElectivePeriods.get(secKey) ?? 0) + value);
  }

  const requiredBySection = new Map<string, number>();
  for (const u of semUnits) {
    if (u.isElective()) continue;
    const periods = u.sessionsPerWeek * u.periodsPerSession;
    for (const secId of u.sectionIds) {
      const secKey = `${u.semesterId ?? ''}|${secId}`;
      requiredBySection.set(secKey, (requiredBySection.get(secKey) ?? 0) + periods);
    }
  }
  for (const [secKey, required] of requiredBySection) {
    const elective = correctedElectivePeriods.get(secKey) ?? 0;
    if (required + elective > MAX_SLOTS_PER_SECTION) {
      const secId = secKey.slice(secKey.indexOf('|') + 1);
      return `Section ${secId} needs ${required + elective} period-slots/week (including electives) but only ${MAX_SLOTS_PER_SECTION} are available.`;
    }
  }

  for (const u of semUnits) {
    if (u.isElective()) continue;
    for (const staffId of u.staffIds) {
      let daysWithFreeBlock = 0;
      for (let d = 1; d <= 5; d++) {
        const dayOcc = ConflictGrid.dayMask(grid.staffOccMap(), staffId, d);
        let found = false;
        for (let startIdx = 0; startIdx + u.periodsPerSession <= slots.length; startIdx++) {
          if (!consecutiveSlots(slots, startIdx, u.periodsPerSession)) continue;
          const startOrder = startIdx + 1;
          const endOrder = startIdx + u.periodsPerSession;
          const blockMask = ConflictGrid.periodMask(startOrder, endOrder);
          if ((dayOcc & blockMask) === 0) { found = true; break; }
        }
        if (found) daysWithFreeBlock++;
      }
      if (daysWithFreeBlock < u.sessionsPerWeek) {
        return `${u.label} needs ${u.sessionsPerWeek} session(s) per week, but a course can meet at most once per day and only ${daysWithFreeBlock} day(s) still have a free block for its lecturer.`;
      }
    }
  }
  return null;
}

// ============================================================================
// Elective group patterns
// ============================================================================

function enumerateElectiveGroupPatterns(
  semUnits: SchedulingUnit[],
  grid: ConflictGrid,
): ElectiveGroupDescriptor[] {
  const electiveByGroupSection = new Map<string, SchedulingUnit[]>();
  for (const u of semUnits) {
    if (!u.isElective()) continue;
    for (const secId of u.sectionIds) {
      const key = `${u.semesterId ?? ''}|${secId}|${u.electiveGroup ?? ''}`;
      const arr = electiveByGroupSection.get(key) ?? [];
      arr.push(u);
      electiveByGroupSection.set(key, arr);
    }
  }

  const descriptors: ElectiveGroupDescriptor[] = [];
  for (const [key, groupUnits] of electiveByGroupSection) {
    // A singleton elective group (e.g. only 1 elective LAB in a section) has
    // no co-location peers to synchronize with. Leaving it to the main MRV
    // backtracking solver avoids prematurely fragmenting 2-period slots in
    // tight (30/30) sections.
    if (groupUnits.length <= 1) continue;
    const first = groupUnits[0];
    const semesterId = first.semesterId ?? '';
    const sectionId = [...groupUnits[0].sectionIds][0];
    const electiveGroup = first.electiveGroup ?? '';
    const allStaffIds = new Set<string>();
    for (const u of groupUnits) for (const sid of u.staffIds) allStaffIds.add(sid);

    const memberKeys: object[] = [];
    const memberPPS: number[] = [];
    const memberStaffIds: Set<string>[] = [];
    const memberMeetingTypes: (string | null)[] = [];
    for (const u of groupUnits) {
      const keyObj = u.assignment ?? u.group!;
      for (let i = 0; i < u.sessionsPerWeek; i++) {
        memberKeys.push(keyObj);
        memberPPS.push(u.periodsPerSession);
        memberStaffIds.push(u.staffIds);
        memberMeetingTypes.push(u.meetingType);
      }
    }

    const pps = Math.max(...groupUnits.map((u) => u.periodsPerSession));
    const maxSessions = Math.max(...groupUnits.map((u) => u.sessionsPerWeek));
    const desc: ElectiveGroupDescriptor = {
      key,
      semesterId,
      sectionId,
      electiveGroup,
      allStaffIds,
      groupUnits,
      memberKeys,
      memberPPS,
      memberStaffIds,
      memberMeetingTypes,
      pps,
      validCandidates: [],
      committedIndex: -1,
    };

    if (maxSessions <= 1) {
      for (let d1 = 1; d1 <= 5; d1++) {
        for (let s1 = 1; s1 + pps - 1 <= 6; s1++) {
          const e1 = s1 + pps - 1;
          const candidate: TimeWindow[] = [{ day: d1, startOrder: s1, endOrder: e1 }];
          if (
            validateElectiveGroupPattern(
              electiveGroup,
              groupUnits,
              allStaffIds,
              semesterId,
              sectionId,
              candidate,
              grid,
            )
          ) {
            desc.validCandidates.push(candidate);
          }
        }
      }
    } else {
      for (let d1 = 1; d1 <= 5; d1++) {
        for (let s1 = 1; s1 + pps - 1 <= 6; s1++) {
          const e1 = s1 + pps - 1;
          for (let d2 = d1 + 1; d2 <= 5; d2++) {
            for (let s2 = 1; s2 + pps - 1 <= 6; s2++) {
              const e2 = s2 + pps - 1;
              const candidate: TimeWindow[] = [
                { day: d1, startOrder: s1, endOrder: e1 },
                { day: d2, startOrder: s2, endOrder: e2 },
              ];
              if (
                validateElectiveGroupPattern(
                  electiveGroup,
                  groupUnits,
                  allStaffIds,
                  semesterId,
                  sectionId,
                  candidate,
                  grid,
                )
              ) {
                desc.validCandidates.push(candidate);
              }
            }
          }
        }
      }
    }
    descriptors.push(desc);
  }
  return descriptors;
}

function validateElectiveGroupPattern(
  electiveGroup: string,
  groupUnits: SchedulingUnit[],
  allStaffIds: Set<string>,
  semesterId: string,
  sectionId: string,
  windows: TimeWindow[],
  grid: ConflictGrid,
): boolean {
  const isLabGroup = groupUnits.length > 0 && groupUnits.every((u) => u.meetingType === 'LAB');
  const requiredLabSlots = isLabGroup ? groupUnits.length : 1;
  for (const w of windows) {
    // canPlace applies the same strict rule used by every real placement:
    // section occupancy must be absent or the exact same elective group/window,
    // and for LAB elective blocks we require enough free LAB rooms for every
    // simultaneous elective lab in this block.
    if (
      !grid.canPlace(
        allStaffIds,
        new Set([sectionId]),
        semesterId,
        w.day,
        w.startOrder,
        w.endOrder,
        electiveGroup,
        isLabGroup ? 'LAB' : 'LECTURE',
        requiredLabSlots,
      )
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Post-commit guard for an elective descriptor.
 *
 * The descriptor itself only reserves section windows; it does not create
 * staff occupancy. This check therefore validates the descriptor's windows
 * against every staff claim that already exists (for example a booking left by
 * an earlier semester) using the same strict canPlace rule. A non-elective,
 * other-section or other-group claim makes the descriptor invalid.
 */
function hasDescriptorStaffConflict(desc: ElectiveGroupDescriptor, grid: ConflictGrid): boolean {
  const windows = desc.validCandidates[desc.committedIndex];
  if (!windows) return false;
  const isLabGroup = desc.groupUnits.length > 0 && desc.groupUnits.every((u) => u.meetingType === 'LAB');
  const requiredLabSlots = isLabGroup ? desc.groupUnits.length : 1;
  for (const w of windows) {
    if (
      !grid.canPlace(
        desc.allStaffIds,
        new Set([desc.sectionId]),
        desc.semesterId,
        w.day,
        w.startOrder,
        w.endOrder,
        desc.electiveGroup,
        isLabGroup ? 'LAB' : 'LECTURE',
        requiredLabSlots,
      )
    ) {
      return true;
    }
  }
  return false;
}

function commitElectiveGroup(desc: ElectiveGroupDescriptor, candidateIndex: number, grid: ConflictGrid): void {
  const windows = desc.validCandidates[candidateIndex];
  grid.placeElectiveGroup(
    desc.allStaffIds,
    desc.sectionId,
    desc.semesterId,
    desc.electiveGroup,
    desc.memberKeys,
    desc.memberPPS,
    desc.memberStaffIds,
    desc.memberMeetingTypes,
    windows,
  );
  desc.committedIndex = candidateIndex;
}

function rollbackElectiveGroup(desc: ElectiveGroupDescriptor, grid: ConflictGrid): void {
  if (desc.committedIndex < 0) return;
  const windows = desc.validCandidates[desc.committedIndex];
  grid.removeElectiveGroup(
    desc.allStaffIds,
    desc.sectionId,
    desc.semesterId,
    desc.electiveGroup,
    desc.memberKeys,
    desc.memberPPS,
    desc.memberStaffIds,
    desc.memberMeetingTypes,
    windows,
  );
  desc.committedIndex = -1;
}

// ============================================================================
// Input validation (port of doGenerate validation rules, pure/in-memory).
// ============================================================================

export function validateSolverInput(input: SolverInput): string[] {
  const errors: string[] = [];
  const scope: Map<string, Set<string>> = input.scope ?? new Map();

  if (scope.size === 0) {
    errors.push('Generation scope is empty. No semesters were selected for this generation.');
  }

  const allAssignments = [...input.assignments];
  const groupedIds = new Set<string>();
  for (const [, members] of input.groupMembersByGroup) {
    for (const m of members) groupedIds.add(m.assignment._id);
  }
  const singletons = allAssignments.filter((a) => !groupedIds.has(a._id));

  for (const a of allAssignments) {
    if (a.assignmentStatus === 'CANCELLED') {
      errors.push(`Cancelled teaching assignment ${a._id} must not be included in generation input.`);
    }
  }

  for (const a of singletons) {
    const course = a.course;
    const reqs = input.requirementsByCourse.get(course._id) ?? [];
    if (reqs.length === 0) {
      errors.push(`No course meeting requirement found for course ${course.courseCode}.`);
    }
    const semErr = validateCourseSemesterCode(course);
    if (semErr) errors.push(semErr);
    const scopeErr = validateCourseGenerationScope(course, scope);
    if (scopeErr) errors.push(scopeErr);
    const ctcErr = validateCsCtSeparation(a);
    if (ctcErr) errors.push(ctcErr);
    const ownErr = validateLecturerOwnership(a);
    if (ownErr) errors.push(ownErr);
    if (!inScope(a, scope)) {
      errors.push(`Assignment ${a._id} (${course.courseCode}) is outside the generation scope.`);
    }
  }

  for (const [, members] of input.groupMembersByGroup) {
    if (!groupSemesterInScope(members[0], scope)) {
      const course = members[0].group.course;
      errors.push(`Combined group for course ${course.courseCode} is outside the generation scope.`);
      continue;
    }
    const inGroupScope = members.every((m) => inScope(m.assignment, scope));
    if (!inGroupScope) {
      errors.push(`Combined group ${members[0].group._id} has member sections outside the generation scope.`);
    }
  }

  return errors;
}

// ============================================================================
// Elective combination search + main solver (threaded with created[] and diag)
// ============================================================================

type ResolvedSolverConfig = typeof DEFAULT_CONFIG;

function tryElectiveGroupCombinations(
  descriptors: ElectiveGroupDescriptor[],
  depth: number,
  semUnits: SchedulingUnit[],
  slots: TimeSlotRef[],
  grid: ConflictGrid,
  sectionDayLoads: Map<string, number[]>,
  solverCtx: SolverContext,
  config: ResolvedSolverConfig,
  now: () => number,
  createRandom: (seed: number) => Random,
  failureReport: string[],
  diag: SolverDiag,
  created: PlacedSchedule[],
  generationId: string,
  dependencyScope: 'semester' | 'global' = 'semester',
  attemptRng: Random | null = null,
  dayOrder: readonly number[] = DEFAULT_DAY_ORDER,
): boolean {
  if (depth === descriptors.length) {
    solverCtx.electiveCombos++;
    if (solverCtx.electiveCombos > config.maxElectiveCombinationAttempts) {
      failureReport.push(
        `Exhausted ${config.maxElectiveCombinationAttempts} elective-group pattern combinations without finding a valid timetable. ` +
          'The constraint set may be too tight for the available time slots.',
      );
      return false;
    }
    if (solverCtx.isTimeUp(now)) {
      failureReport.push(
        `Generation time limit reached after ${solverCtx.electiveCombos} elective combinations. ` +
          `Solver explored ${solverCtx.totalNodes} nodes.`,
      );
      return false;
    }
    const infeasible = quickFeasibilityCheck(semUnits, slots, grid);
    if (infeasible !== null) {
      if (failureReport.length === 0) failureReport.push(infeasible);
      return false;
    }
    return solveWithRestarts(
      semUnits, slots, grid, sectionDayLoads, solverCtx, config, now, createRandom, failureReport,
      diag, created, generationId, dependencyScope, attemptRng, dayOrder,
    );
  }

  const desc = descriptors[depth];
  if (desc.validCandidates.length === 0) {
    failureReport.push(`No valid elective group pattern found for ${desc.key}`);
    return false;
  }

  for (let ci = 0; ci < desc.validCandidates.length; ci++) {
    if (solverCtx.totalNodes >= config.maxNodesPerAttempt || solverCtx.isTimeUp(now)) {
      return false;
    }
    commitElectiveGroup(desc, ci, grid);

    if (hasDescriptorStaffConflict(desc, grid)) {
      rollbackElectiveGroup(desc, grid);
      solverCtx.candidatesSkipped++;
      diag.pruneCounts.electiveCrossSection++;
      continue;
    }

    if (depth < descriptors.length - 1) {
      const infeasible = quickFeasibilityCheck(semUnits, slots, grid);
      if (infeasible !== null) {
        rollbackElectiveGroup(desc, grid);
        solverCtx.forwardCheckPrunes++;
        if (failureReport.length === 0) failureReport.push(infeasible);
        continue;
      }
    }

    if (
      tryElectiveGroupCombinations(
        descriptors, depth + 1, semUnits, slots, grid, sectionDayLoads,
        solverCtx, config, now, createRandom, failureReport, diag, created, generationId,
        dependencyScope, attemptRng, dayOrder,
      )
    ) {
      return true;
    }

    if (
      solverCtx.electiveCombos > config.maxElectiveCombinationAttempts ||
      solverCtx.timeoutReason !== null ||
      solverCtx.isTimeUp(now)
    ) {
      rollbackElectiveGroup(desc, grid);
      return false;
    }

    rollbackElectiveGroup(desc, grid);
    failureReport.length = 0;
  }
  return false;
}

function solveWithRestarts(
  semUnits: SchedulingUnit[],
  slots: TimeSlotRef[],
  grid: ConflictGrid,
  sectionDayLoads: Map<string, number[]>,
  solverCtx: SolverContext,
  config: ResolvedSolverConfig,
  now: () => number,
  createRandom: (seed: number) => Random,
  failureReport: string[],
  diag: SolverDiag,
  created: PlacedSchedule[],
  generationId: string,
  dependencyScope: 'semester' | 'global' = 'semester',
  attemptRng: Random | null = null,
  dayOrder: readonly number[] = DEFAULT_DAY_ORDER,
): boolean {
  diag.reset();
  const dependencies = computeDependencies(semUnits, {
    crossSemester: dependencyScope === 'global',
    theatreCapacity: config.theatreCapacity,
    labCapacity: config.labCapacity,
  });
  const coursePeers = computeCoursePeers(semUnits);

  for (let attempt = 0; attempt < config.maxSolveAttempts; attempt++) {
    if (solverCtx.isTimeUp(now)) break;
    solverCtx.totalSolveAttempts++;
    const attemptUnits = [...semUnits];
    const localRng =
      attemptRng !== null
        ? attemptRng
        : attempt > 0
          ? createRandom(0x5eed + attempt * 101)
          : null;
    if (attempt > 0 && localRng !== null) {
      shuffle(attemptUnits, localRng.nextDouble.bind(localRng));
    }
    const counter = [0];
    const iterationLimitReached = [false];
    const usedDaysByCourse = new Map<object, Set<number>>();
    const placedCounts = new Map<SchedulingUnit, number>();
    const candidateCache: CandidateCache = new Map();

    if (
      solveRecursive(
        attemptUnits, slots, grid, usedDaysByCourse, placedCounts,
        sectionDayLoads, solverCtx, diag, config, now, localRng, dayOrder,
        dependencies, coursePeers, candidateCache, counter, iterationLimitReached, failureReport,
        created, generationId,
      )
    ) {
      return true;
    }
    if (!iterationLimitReached[0]) {
      // Genuinely UNSAT: make sure the caller always gets an explanation.
      if (failureReport.length === 0) {
        failureReport.push(
          'No valid timetable exists for the given constraints (the selected scope cannot be scheduled under the current hard rules).',
        );
      }
      return false;
    }
    failureReport.length = 0;
  }
  if (failureReport.length === 0) {
    failureReport.push('No valid timetable exists for the given constraints.');
  }
  return false;
}

/**
 * Candidate cache keyed by unit AND by the exact "days already used" signature
 * the candidate list was computed for.
 *
 * A unit's legal placements depend on exactly three things:
 *   1. the days its course already occupies (same-course-per-day rule),
 *   2. the occupancy of its lecturers and sections in the conflict grid,
 *   3. the elective shared window (only for elective units).
 *
 * (2) and (3) only change when a unit that shares a lecturer or a section is
 * placed; those units are exactly the dependency set, and their cache entries
 * are dropped when they are invalidated. (1) is captured by the signature, so
 * a cached list is reused whenever the same unit is queried again with the same
 * used-day set — which is the common case while the search walks one branch.
 */
type CandidateCache = Map<SchedulingUnit, Map<string, PlacementOption[]>>;

function usedDaysSignature(usedDays: Set<number>): string {
  if (usedDays.size === 0) return '';
  return [...usedDays].sort((a, b) => a - b).join(',');
}

/**
 * Cached candidate lookup. Falls back to a full candidate generation and
 * remembers the result for the given used-day signature.
 */
function optionsForUnit(
  unit: SchedulingUnit,
  usedDays: Set<number>,
  slots: TimeSlotRef[],
  grid: ConflictGrid,
  cache: CandidateCache,
  diag: SolverDiag,
  dayOrder: readonly number[] = DEFAULT_DAY_ORDER,
): PlacementOption[] {
  const signature = usedDaysSignature(usedDays);
  let perUnit = cache.get(unit);
  if (perUnit) {
    const cached = perUnit.get(signature);
    if (cached) {
      diag.cacheHits++;
      return cached;
    }
  }

  diag.cacheMisses++;
  diag.gvpCalls++;
  diag.candidateEvaluations++;
  const options = generateValidPlacements(unit, usedDays, slots, grid, dayOrder);
  if (!perUnit) {
    perUnit = new Map<string, PlacementOption[]>();
    cache.set(unit, perUnit);
  }
  perUnit.set(signature, options);
  return options;
}

function solveRecursive(
  units: SchedulingUnit[],
  slots: TimeSlotRef[],
  grid: ConflictGrid,
  usedDaysByCourse: Map<object, Set<number>>,
  placedCounts: Map<SchedulingUnit, number>,
  sectionDayLoads: Map<string, number[]>,
  solverCtx: SolverContext,
  diag: SolverDiag,
  config: ResolvedSolverConfig,
  now: () => number,
  attemptRng: Random | null,
  dayOrder: readonly number[],
  dependencies: Map<SchedulingUnit, Set<SchedulingUnit>>,
  coursePeers: Map<object, SchedulingUnit[]>,
  candidateCache: CandidateCache,
  counter: number[],
  iterationLimitReached: boolean[],
  failureReport: string[],
  created: PlacedSchedule[],
  generationId: string,
): boolean {
  const placedCount = countFullyPlaced(units, placedCounts);
  if (placedCount >= units.length) return true;

  solverCtx.totalNodes++;
  diag.nodesExplored++;
  counter[0]++;
  if (counter[0] > config.maxNodesPerAttempt || solverCtx.isTimeUp(now)) {
    iterationLimitReached[0] = true;
    if (counter[0] > config.maxNodesPerAttempt) {
      diag.pruneCounts.nodeLimit++;
      solverCtx.markTimeout('node_limit');
    } else {
      diag.pruneCounts.timeLimit++;
      solverCtx.markTimeout('time_limit');
    }
    return false;
  }

  const depth = placedCount;
  if (depth > diag.depthMax) diag.depthMax = depth;

  const bestUnit = selectMostConstrainedUnit(
    units, slots, grid, usedDaysByCourse, placedCounts, candidateCache, dependencies, diag, dayOrder,
  );
  if (bestUnit === null) return true;

  const usedDays = usedDaysByCourse.get(courseKey(bestUnit)) ?? new Set<number>();
  const options = optionsForUnit(bestUnit, usedDays, slots, grid, candidateCache, diag, dayOrder);

  if (options.length === 0) {
    diag.pruneCounts.noOptions++;
    // Dead-end explanations are diagnostics only. They must NOT be written
    // into the shared failure report, because the report is the signal used
    // to decide whether the whole generation failed. A branch that was
    // explored and rejected must not turn a successful solve into a failure.
    if (diag.lastDeadEnd.length === 0) {
      diagnoseUnit(bestUnit, slots, usedDays, diag.lastDeadEnd);
    }
    return false;
  }

  const optionScores = new Map<PlacementOption, number>();
  for (const opt of options) {
    optionScores.set(
      opt,
      evaluatePlacement(bestUnit, opt, sectionDayLoads, grid, config.consecutivePreservationWeight),
    );
  }
  // Sort a copy: the cached candidate list must keep its generation order so
  // that reusing it never changes the search path.
  const orderedOptions = [...options].sort((a, b) => optionScores.get(b)! - optionScores.get(a)!);

  // Score-preserving randomization: shuffle ONLY within equal-score tiers using
  // the single per-attempt RNG stream (never re-seeding per node and never
  // promoting a worse-scoring candidate above a better-scoring candidate).
  if (attemptRng !== null) {
    shuffleWithinScoreTiers(orderedOptions, optionScores, attemptRng);
  }

  // The grid is about to change, so this unit's cached candidate lists are no
  // longer valid. They are restored below once the branch is fully undone.
  const nodeSignature = usedDaysSignature(usedDays);
  candidateCache.delete(bestUnit);

  for (const opt of orderedOptions) {
    const occurrence = usedDays.size + 1;
    const periodCount = opt.endOrder - opt.startOrder + 1;
    const firstPlacement = placedCounts.size === 0;

    grid.place(
      bestUnit.staffIds,
      bestUnit.sectionIds,
      bestUnit.semesterId,
      opt.day,
      opt.startOrder,
      opt.endOrder,
      bestUnit.electiveGroup,
      bestUnit,
      occurrence,
      bestUnit.meetingType,
    );
    for (const sectionId of bestUnit.sectionIds) {
      const key = `${bestUnit.semesterId ?? ''}|${sectionId}`;
      const loads = sectionDayLoads.get(key) ?? new Array(6).fill(0);
      loads[opt.day] += periodCount;
      sectionDayLoads.set(key, loads);
    }
    usedDays.add(opt.day);
    usedDaysByCourse.set(courseKey(bestUnit), usedDays);
    placedCounts.set(bestUnit, (placedCounts.get(bestUnit) ?? 0) + 1);
    created.push(buildPlacedSchedule(generationId, bestUnit, opt.day, opt.startIdx, slots));
    diag.placements++;

    invalidateAffected(bestUnit, dependencies, candidateCache);

    // Forward check: verify that the units affected by this placement still
    // have a legal placement. Units that share neither a lecturer, a section
    // nor a course with the placed unit cannot change verdict, so they are
    // not re-checked (their verdict was already verified in an ancestor node).
    // The very first placement of a branch still runs the full check.
    diag.forwardCheckPrunes++;
    const forwardOk = firstPlacement
      ? forwardCheck(units, slots, grid, usedDaysByCourse, placedCounts)
      : forwardCheckAffected(
          bestUnit,
          units,
          slots,
          grid,
          usedDaysByCourse,
          placedCounts,
          dependencies,
          coursePeers,
          candidateCache,
          diag,
        );

    if (forwardOk &&
        solveRecursive(
          units, slots, grid, usedDaysByCourse, placedCounts,
          sectionDayLoads, solverCtx, diag, config, now, attemptRng, dayOrder,
          dependencies, coursePeers, candidateCache, counter, iterationLimitReached, failureReport,
          created, generationId,
        )) {
      return true;
    }

    diag.backtracks++;
    placedCounts.set(bestUnit, (placedCounts.get(bestUnit) ?? 0) - 1);
    if ((placedCounts.get(bestUnit) ?? 0) <= 0) placedCounts.delete(bestUnit);
    grid.remove(
      bestUnit.staffIds,
      bestUnit.sectionIds,
      bestUnit.semesterId,
      opt.day,
      opt.startOrder,
      opt.endOrder,
      bestUnit.electiveGroup,
      bestUnit,
      occurrence,
      bestUnit.meetingType,
    );
    for (const sectionId of bestUnit.sectionIds) {
      const key = `${bestUnit.semesterId ?? ''}|${sectionId}`;
      const loads = sectionDayLoads.get(key);
      if (loads) loads[opt.day] -= periodCount;
    }
    usedDays.delete(opt.day);
    if (usedDays.size === 0) usedDaysByCourse.delete(courseKey(bestUnit));
    invalidateAffected(bestUnit, dependencies, candidateCache);
    created.pop();
    if (iterationLimitReached[0]) break;
  }

  // The grid is back to its state at the start of this node, so the candidate
  // list computed here is valid again and can be reused by sibling branches.
  candidateCache.set(bestUnit, new Map<string, PlacementOption[]>([[nodeSignature, options]]));

  return false;
}

function countFullyPlaced(units: SchedulingUnit[], placedCounts: Map<SchedulingUnit, number>): number {
  let placed = 0;
  for (const u of units) {
    if ((placedCounts.get(u) ?? 0) >= u.sessionsPerWeek) placed++;
    else break;
  }
  return placed;
}

/**
 * Does this unit consume a theatre?
 *
 * A combined lecture (two or more sections sharing one delivery) is taught in
 * a theatre; a combined LAB is not. Single-section lectures never need one.
 */
function consumesTheatre(u: SchedulingUnit): boolean {
  return u.group !== null && u.meetingType !== 'LAB' && u.sectionIds.size > 1;
}

/**
 * Dependency graph used to invalidate cached candidate lists.
 *
 * A unit's legal placements change when a unit that shares a lecturer or a
 * section with it is placed. Two extra couplings exist:
 *
 *   • `crossSemester` — when one search spans several semesters, a lecturer
 *     who teaches in two of them couples them even though the per-semester
 *     search never sees that (each semester used to be solved on its own).
 *   • the theatre inventory — a shared, generation-wide resource. Every
 *     combined lecture occupies one theatre for its whole window, so ANY
 *     other combined lecture's legal windows depend on it, even across
 *     semesters and even without a shared lecturer or section.
 *
 * Without the theatre edge the candidate cache would keep stale windows for
 * the combined lectures of the other semesters and the solver would book more
 * concurrent combined lectures than there are theatres.
 */
function computeDependencies(
  units: SchedulingUnit[],
  options: { crossSemester?: boolean; theatreCapacity?: number; labCapacity?: number } = {},
): Map<SchedulingUnit, Set<SchedulingUnit>> {
  const deps = new Map<SchedulingUnit, Set<SchedulingUnit>>();
  for (const u of units) deps.set(u, new Set());
  for (let i = 0; i < units.length; i++) {
    for (let j = i + 1; j < units.length; j++) {
      const a = units[i];
      const b = units[j];
      if (
        !options.crossSemester &&
        a.semesterId !== null &&
        a.semesterId !== b.semesterId
      ) {
        continue;
      }
      if (!isDisjoint(a.staffIds, b.staffIds) || !isDisjoint(a.sectionIds, b.sectionIds)) {
        deps.get(a)!.add(b);
        deps.get(b)!.add(a);
      }
    }
  }
  if (Number.isFinite(options.theatreCapacity ?? Number.POSITIVE_INFINITY)) {
    const theatreUnits = units.filter(consumesTheatre);
    for (let i = 0; i < theatreUnits.length; i++) {
      for (let j = i + 1; j < theatreUnits.length; j++) {
        deps.get(theatreUnits[i])!.add(theatreUnits[j]);
        deps.get(theatreUnits[j])!.add(theatreUnits[i]);
      }
    }
  }
  if (Number.isFinite(options.labCapacity ?? Number.POSITIVE_INFINITY)) {
    const labUnits = units.filter((u) => u.meetingType === 'LAB');
    for (let i = 0; i < labUnits.length; i++) {
      for (let j = i + 1; j < labUnits.length; j++) {
        deps.get(labUnits[i])!.add(labUnits[j]);
        deps.get(labUnits[j])!.add(labUnits[i]);
      }
    }
  }
  return deps;
}

/**
 * Units that share the same course key (same assignment, or same combined
 * teaching group). Their "days already used" set is shared, so a placement
 * changes their available days even when they share no lecturer or section.
 */
function computeCoursePeers(units: SchedulingUnit[]): Map<object, SchedulingUnit[]> {
  const peers = new Map<object, SchedulingUnit[]>();
  for (const u of units) {
    const key = courseKey(u);
    const arr = peers.get(key) ?? [];
    arr.push(u);
    peers.set(key, arr);
  }
  return peers;
}

function isDisjoint(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return true;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const v of small) if (large.has(v)) return false;
  return true;
}

// ============================================================================
// MRV selection (port of selectMostConstrainedUnit)
// ============================================================================

function selectMostConstrainedUnit(
  units: SchedulingUnit[],
  slots: TimeSlotRef[],
  grid: ConflictGrid,
  usedDaysByCourse: Map<object, Set<number>>,
  placedCounts: Map<SchedulingUnit, number>,
  candidateCache: CandidateCache,
  dependencies: Map<SchedulingUnit, Set<SchedulingUnit>>,
  diag: SolverDiag,
  dayOrder: readonly number[] = DEFAULT_DAY_ORDER,
): SchedulingUnit | null {
  let best: SchedulingUnit | null = null;
  let bestBucket = Infinity;
  let bestPriority = Infinity;
  let minOptions = Infinity;

  for (const u of units) {
    if ((placedCounts.get(u) ?? 0) >= u.sessionsPerWeek) continue;
    const combined = u.isCombined();
    // Bucket 0: pre-reserved electives (windows already fixed by electiveSearch;
    //   placing them first immediately claims their real labOcc/staff slots so
    //   required LABs never steal their lab rooms).
    // Bucket 1: combined units (keeps multi-section cohorts A+B+C / A+B+CT aligned).
    // Bucket 2: non-combined required units.
    const bucket = u.electiveGroup !== null ? 0 : combined ? 1 : 2;
    const priority = u.structuralPriority;
    const usedDays = usedDaysByCourse.get(courseKey(u)) ?? new Set<number>();

    const options = optionsForUnit(u, usedDays, slots, grid, candidateCache, diag, dayOrder);

    const optionsCount = options.length;
    diag.mrvUnitsScanned++;

    if (optionsCount === 0) {
      diag.anchorPhase = combined;
      return u;
    }

    if (
      best === null ||
      bucket < bestBucket ||
      (bucket === bestBucket && priority < bestPriority) ||
      (bucket === bestBucket && priority === bestPriority && optionsCount < minOptions)
    ) {
      best = u;
      bestBucket = bucket;
      bestPriority = priority;
      minOptions = optionsCount;
    }
  }
  diag.mrvCalls++;
  diag.anchorPhase = bestBucket === 1;
  return best;
}

function invalidateAffected(
  placed: SchedulingUnit,
  dependencies: Map<SchedulingUnit, Set<SchedulingUnit>>,
  candidateCache: CandidateCache,
): void {
  const affected = dependencies.get(placed);
  if (affected) {
    for (const dep of affected) {
      // Drop every cached signature for the dependent unit: its legal
      // placements changed because the grid changed.
      candidateCache.delete(dep);
    }
  }
}

// ============================================================================
// Candidate generation & scoring
// ============================================================================

export function generateValidPlacements(
  unit: SchedulingUnit,
  usedDays: Set<number>,
  slots: TimeSlotRef[],
  grid: ConflictGrid,
  dayOrder: readonly number[] = DEFAULT_DAY_ORDER,
): PlacementOption[] {
  const occurrence = usedDays.size + 1;
  let forced: [number, number, number] | null = null;
  let forcedNested = false;
  if (unit.isElective() && unit.sectionIds.size > 0) {
    const sectionId = [...unit.sectionIds][0];
    const fw = grid.forcedWindow(unit.electiveGroup ?? '', sectionId, unit.semesterId ?? null, occurrence);
    if (fw && !usedDays.has(fw[0])) {
      const fwLen = fw[2] - fw[1] + 1;
      if (fwLen === unit.periodsPerSession) {
        forced = fw;
      } else if (unit.periodsPerSession < fwLen) {
        forced = fw;
        forcedNested = true;
      }
    }
  }

  const options: PlacementOption[] = [];
  for (const day of dayOrder) {
    if (usedDays.has(day)) continue;
    for (let startIdx = 0; startIdx + unit.periodsPerSession <= slots.length; startIdx++) {
      if (!consecutiveSlots(slots, startIdx, unit.periodsPerSession)) continue;
      const startOrder = startIdx + 1;
      const endOrder = startIdx + unit.periodsPerSession;
      if (forced !== null) {
        if (forcedNested) {
          if (day !== forced[0] || startOrder < forced[1] || endOrder > forced[2]) continue;
        } else if (day !== forced[0] || startOrder !== forced[1] || endOrder !== forced[2]) {
          continue;
        }
      }
      if (
        !grid.canPlace(
          unit.staffIds,
          unit.sectionIds,
          unit.semesterId,
          day,
          startOrder,
          endOrder,
          unit.electiveGroup,
          unit.meetingType,
        )
      ) {
        continue;
      }
      options.push(new PlacementOptionCls(day, startIdx, unit.periodsPerSession));
    }
  }
  return options;
}

class PlacementOptionCls implements PlacementOption {
  readonly day: number;
  readonly startIdx: number;
  readonly endIdx: number;
  readonly startOrder: number;
  readonly endOrder: number;
  constructor(day: number, startIdx: number, periodsPerSession: number) {
    this.day = day;
    this.startIdx = startIdx;
    this.endIdx = startIdx + periodsPerSession - 1;
    this.startOrder = startIdx + 1;
    this.endOrder = startIdx + periodsPerSession;
  }
}

function evaluatePlacement(
  unit: SchedulingUnit,
  opt: PlacementOption,
  sectionDayLoads: Map<string, number[]>,
  grid: ConflictGrid,
  consecutiveWeight: number,
): number {
  const dayBal = dayBalancePenalty(unit, opt, sectionDayLoads);
  const consec = consecutivePreservationPenalty(unit, opt, grid);
  let penalty = dayBal;
  if (consecutiveWeight > 0) penalty += consecutiveWeight * consec;
  // For 1-period sessions, strongly prefer packing into an already-broken
  // 2-period slot (0 disjoint 2p-capacity lost) over shattering a fresh day's
  // 2-period capacity — critical when sections need 10-12 2p blocks/week.
  if (unit.periodsPerSession === 1) {
    penalty += 10 * disjoint2pCapacityLoss(unit, opt, grid);
  }
  return -penalty;
}

function maxDisjoint2p(mask: number): number {
  let total = 0;
  let run = 0;
  for (let i = 0; i < 6; i++) {
    if ((mask & (1 << i)) === 0) {
      run++;
    } else {
      total += run >> 1;
      run = 0;
    }
  }
  return total + (run >> 1);
}

function disjoint2pCapacityLoss(unit: SchedulingUnit, opt: PlacementOption, grid: ConflictGrid): number {
  const placementMask = ConflictGrid.periodMask(opt.startOrder, opt.endOrder);
  let loss = 0;
  for (const sectionId of unit.sectionIds) {
    let occ = 0;
    const occs = grid.sectionOccs(unit.semesterId ?? '', sectionId, opt.day);
    if (occs) for (const o of occs.values()) occ |= o.mask;
    loss += maxDisjoint2p(occ) - maxDisjoint2p(occ | placementMask);
  }
  return loss;
}

function consecutivePreservationPenalty(unit: SchedulingUnit, opt: PlacementOption, grid: ConflictGrid): number {
  const placementMask = ConflictGrid.periodMask(opt.startOrder, opt.endOrder);
  let penalty = 0;
  for (const sectionId of unit.sectionIds) {
    let occ = 0;
    const occs = grid.sectionOccs(unit.semesterId ?? '', sectionId, opt.day);
    if (occs) for (const o of occs.values()) occ |= o.mask;
    penalty += freeAdjacentWindows(occ) - freeAdjacentWindows(occ | placementMask);
  }
  return penalty;
}

function freeAdjacentWindows(mask: number): number {
  let count = 0;
  for (let p = 1; p <= 5; p++) {
    const window = (1 << (p - 1)) | (1 << p);
    if ((mask & window) === 0) count++;
  }
  return count;
}

/**
 * Value ordering penalty.
 *
 * Scores candidate placements based on how many valid placements remain
 * for dependent unplaced units (same staff OR same section) after each
 * placement. Prefers placements that preserve the most future options,
 * preventing bad early choices that consume scarce time slots needed by
 * dependent units.
 *
 * Read-only: temporarily places the unit in the grid, counts dependent
 * unit options, then removes the placement. Does not mutate any solver
 * input permanently.
 *
 * @param unit - The unit being placed
 * @param opt - The candidate placement option
 * @param slots - Available time slots
 * @param grid - Current conflict grid
 * @param units - All units in the current semester
 * @param usedDaysByCourse - Days already used by each course (keyed by courseKey)
 * @param placedCounts - Number of sessions already placed per unit
 * @returns Penalty score (negative: more remaining options = lower penalty = higher score)
 */
export function valueOrderPenalty(
  unit: SchedulingUnit,
  opt: PlacementOption,
  slots: TimeSlotRef[],
  grid: ConflictGrid,
  units: SchedulingUnit[],
  usedDaysByCourse: Map<object, Set<number>>,
  placedCounts: Map<SchedulingUnit, number>,
): number {
  // Find dependent units: same staff OR same section, not yet fully placed
  const dependentUnits: SchedulingUnit[] = [];
  for (const u of units) {
    if ((placedCounts.get(u) ?? 0) >= u.sessionsPerWeek) continue;
    if (u === unit) continue;

    const sharesStaff = [...u.staffIds].some(s => unit.staffIds.has(s));
    const sharesSection = [...u.sectionIds].some(s => unit.sectionIds.has(s));
    if (!sharesStaff && !sharesSection) continue;

    dependentUnits.push(u);
  }

  if (dependentUnits.length === 0) return 0;

  // Temporarily place our unit to simulate its impact on dependents
  grid.place(
    unit.staffIds,
    unit.sectionIds,
    unit.semesterId,
    opt.day,
    opt.startOrder,
    opt.endOrder,
    unit.electiveGroup,
    unit,
    1,
    unit.meetingType,
  );

  try {
    let totalRemainingOptions = 0;

    for (const depUnit of dependentUnits) {
      const usedDays = usedDaysByCourse.get(courseKey(depUnit)) ?? new Set<number>();
      const depOptions = generateValidPlacements(depUnit, usedDays, slots, grid);
      totalRemainingOptions += depOptions.length;
    }

    return -totalRemainingOptions; // Negative: more remaining options = lower penalty = higher score
  } finally {
    grid.remove(
      unit.staffIds,
      unit.sectionIds,
      unit.semesterId,
      opt.day,
      opt.startOrder,
      opt.endOrder,
      unit.electiveGroup,
      unit,
      1,
      unit.meetingType,
    );
  }
}

function dayBalancePenalty(
  unit: SchedulingUnit,
  opt: PlacementOption,
  sectionDayLoads: Map<string, number[]>,
): number {
  let worst = 0;
  const periodCount = opt.endOrder - opt.startOrder + 1;
  for (const sectionId of unit.sectionIds) {
    const key = `${unit.semesterId ?? ''}|${sectionId}`;
    const base = sectionDayLoads.get(key);
    const loads = base ? base.slice() : new Array(6).fill(0);
    loads[opt.day] += periodCount;
    const penalty = dayImbalancePenalty(loads);
    if (penalty > worst) worst = penalty;
  }
  return worst;
}

function dayImbalancePenalty(loads: number[]): number {
  let total = 0;
  for (let d = 1; d <= 5; d++) total += loads[d];
  const avg = total / 5;
  let ssd = 0;
  for (let d = 1; d <= 5; d++) {
    const dev = loads[d] - avg;
    ssd += dev * dev;
  }
  return Math.round(ssd);
}

// ============================================================================
// Slot helpers
// ============================================================================

export function consecutiveSlots(slots: TimeSlotRef[], startIdx: number, perSession: number): boolean {
  if (startIdx < 0 || perSession <= 0 || startIdx + perSession > slots.length) return false;
  for (let i = startIdx; i < startIdx + perSession - 1; i++) {
    const end = slots[i].endTime;
    const nextStart = slots[i + 1].startTime;
    if (end !== nextStart) {
      const curPeriod = slots[i].periodNo;
      const nextPeriod = slots[i + 1].periodNo;
      if (curPeriod === 3 && nextPeriod === 4) return true;
      return false;
    }
  }
  return true;
}

/**
 * Count the number of set bits in a 32-bit integer.
 * Java-equivalent of Integer.bitCount(n).
 */
function bitCount(n: number): number {
  let count = 0;
  while (n !== 0) {
    count += n & 1;
    n >>>= 1;
  }
  return count;
}

type ForwardCheckFailure = 'days' | 'periods' | 'no_placement';

/**
 * The three forward-check conditions for a single unit.
 *
 * Returns the reason the unit failed, or null when the unit is still viable.
 * `options` may be supplied by the caller when the candidate list has already
 * been computed (cached); it is then reused for check 3.
 */
function forwardCheckUnit(
  u: SchedulingUnit,
  slots: TimeSlotRef[],
  grid: ConflictGrid,
  used: Set<number>,
  remainingSessions: number,
  options: PlacementOption[] | null,
): ForwardCheckFailure | null {
  // Check 1: enough unused days for remaining sessions
  let availableDays = 0;
  for (let d = 1; d <= 5; d++) {
    if (!used.has(d)) availableDays++;
  }
  if (availableDays < remainingSessions) {
    return 'days';
  }

  // Check 2: enough total UNIQUE free periods across available days
  let freePeriodMask = 0;
  for (let d = 1; d <= 5; d++) {
    if (used.has(d)) continue;
    for (let startIdx = 0; startIdx + u.periodsPerSession <= slots.length; startIdx++) {
      if (!consecutiveSlots(slots, startIdx, u.periodsPerSession)) continue;
      const startOrder = startIdx + 1;
      const endOrder = startIdx + u.periodsPerSession;
      if (
        grid.canPlace(
          u.staffIds,
          u.sectionIds,
          u.semesterId,
          d,
          startOrder,
          endOrder,
          u.electiveGroup,
          u.meetingType,
        )
      ) {
        for (let p = startOrder; p <= endOrder; p++) {
          freePeriodMask |= (1 << ((d - 1) * 6 + (p - 1)));
        }
      }
    }
  }
  const uniqueFreePeriods = bitCount(freePeriodMask);
  const requiredPeriods = remainingSessions * u.periodsPerSession;
  if (uniqueFreePeriods < requiredPeriods) {
    return 'periods';
  }

  // Check 3: at least one valid placement for next session
  const opts = options ?? generateValidPlacements(u, used, slots, grid);
  if (opts.length === 0) {
    return 'no_placement';
  }
  return null;
}

/**
 * Forward check (port of TimetableGenerationService.forwardCheck()).
 *
 * After a placement is committed, verifies that every remaining unplaced
 * scheduling unit still has at least one valid placement. If any unit has
 * an empty domain, the current branch is dead and should be backtracked
 * immediately instead of recursing deeper.
 *
 * Checks (in order of increasing cost):
 *   1. Enough unused days for remaining sessions
 *   2. Enough total UNIQUE free periods across available days
 *   3. At least one valid placement for the next session
 *
 * Read-only: does not mutate the grid, usedDaysByCourse, placedCounts, or
 * any solver input.
 */
export function forwardCheck(
  units: SchedulingUnit[],
  slots: TimeSlotRef[],
  grid: ConflictGrid,
  usedDaysByCourse: Map<object, Set<number>>,
  placedCounts: Map<SchedulingUnit, number>,
): boolean {
  for (const u of units) {
    if ((placedCounts.get(u) ?? 0) >= u.sessionsPerWeek) continue;

    const remainingSessions = u.sessionsPerWeek - (placedCounts.get(u) ?? 0);
    const used = usedDaysByCourse.get(courseKey(u)) ?? new Set<number>();

    if (forwardCheckUnit(u, slots, grid, used, remainingSessions, null) !== null) {
      return false;
    }
  }
  return true;
}

/**
 * Scoped forward check.
 *
 * Only the units whose verdict can have changed since the previous check are
 * re-evaluated:
 *   • units that share a lecturer or a section with the just-placed unit
 *     (their legal placements depend on the conflict grid), and
 *   • units of the same course (their available days depend on the
 *     same-course-per-day rule).
 *
 * Every other unit keeps the verdict it received in an ancestor node, so this
 * is equivalent to the full forward check but costs O(affected) instead of
 * O(all units) per node.
 */
function forwardCheckAffected(
  placed: SchedulingUnit,
  units: SchedulingUnit[],
  slots: TimeSlotRef[],
  grid: ConflictGrid,
  usedDaysByCourse: Map<object, Set<number>>,
  placedCounts: Map<SchedulingUnit, number>,
  dependencies: Map<SchedulingUnit, Set<SchedulingUnit>>,
  coursePeers: Map<object, SchedulingUnit[]>,
  candidateCache: CandidateCache,
  diag: SolverDiag,
): boolean {
  const affected = new Set<SchedulingUnit>();
  for (const dep of dependencies.get(placed) ?? []) affected.add(dep);
  for (const peer of coursePeers.get(courseKey(placed)) ?? []) affected.add(peer);

  for (const u of affected) {
    if ((placedCounts.get(u) ?? 0) >= u.sessionsPerWeek) continue;

    const remainingSessions = u.sessionsPerWeek - (placedCounts.get(u) ?? 0);
    const used = usedDaysByCourse.get(courseKey(u)) ?? new Set<number>();
    const options = optionsForUnit(u, used, slots, grid, candidateCache, diag);
    const failure = forwardCheckUnit(u, slots, grid, used, remainingSessions, options);
    if (failure !== null) {
      if (failure === 'days') diag.pruneCounts.forwardCheckDays++;
      else if (failure === 'periods') diag.pruneCounts.forwardCheckPeriods++;
      else diag.pruneCounts.forwardCheckNoPlacement++;
      // Diagnostics only: a pruned branch is not a generation failure.
      diag.lastPrune = {
        unit: u.label,
        reason:
          failure === 'days'
            ? 'not enough unused teaching days left'
            : failure === 'periods'
              ? 'not enough free period-slots left'
              : 'no legal placement left',
      };
      return false;
    }
  }
  return true;
}

// ============================================================================
// Build schedule row (port of buildSchedule)
// ============================================================================

function buildPlacedSchedule(
  generationId: string,
  unit: SchedulingUnit,
  day: number,
  startIdx: number,
  slots: TimeSlotRef[],
): PlacedSchedule {
  const startSlot = slots[startIdx];
  const endSlot = slots[startIdx + unit.periodsPerSession - 1];
  const course = unit.assignment?.course ?? unit.group?.course ?? null;
  const staffName = unit.staffName;
  return {
    generationId,
    teachingAssignmentId: unit.assignment ? unit.assignment._id : null,
    teachingGroupId: unit.group ? unit.group._id : null,
    dayOfWeek: day,
    startSlotId: startSlot._id,
    endSlotId: endSlot._id,
    startPeriodNo: startSlot.periodNo,
    endPeriodNo: endSlot.periodNo,
    scheduleType: 'COURSE',
    scheduleStatus: 'PENDING',
    meetingType: unit.meetingType,
    courseCode: course?.courseCode ?? '?',
    courseName: course?.courseName ?? '?',
    staffName,
    staffIds: [...unit.staffIds],
    sectionName: unit.sectionNamesLabel,
    sectionIds: [...unit.sectionIds],
    semesterId: unit.semesterId,
    semesterNo: course?.semesterNo ?? null,
    electiveGroup: unit.electiveGroup,
  };
}

// ============================================================================
// Fillers (port of placeSectionSpecial / freeSlotsFor)
// ============================================================================

function freeSlotsFor(
  semesterId: string | null,
  sectionId: string,
  slots: TimeSlotRef[],
  created: PlacedSchedule[],
): [number, number][] {
  const freeSlots: [number, number][] = [];
  if (semesterId === null) return freeSlots;
  for (let day = 1; day <= 5; day++) {
    for (const slot of slots) {
      const order = slot.periodNo;
      const occupiedByCourse = created.some(
        (s) =>
          s.scheduleType === 'COURSE' &&
          s.sectionIds.includes(sectionId) &&
          s.semesterId === semesterId &&
          s.dayOfWeek === day &&
          s.startPeriodNo <= order &&
          s.endPeriodNo >= order,
      );
      if (!occupiedByCourse) freeSlots.push([day, order]);
    }
  }
  return freeSlots;
}

function placeSectionSpecial(
  generationId: string,
  semesterId: string | null,
  sectionId: string,
  freeSlots: [number, number][],
  slots: TimeSlotRef[],
  created: PlacedSchedule[],
  placedKeys: Set<string>,
): void {
  if (semesterId === null) return;
  let lms = 0;
  let assignmentCount = 0;
  const emptySlots: [number, number][] = [];
  for (const fs of freeSlots) {
    const existing = fillerTypeAt(created, fs[0], fs[1], sectionId, semesterId);
    if (existing === 'LMS') lms++;
    else if (existing === 'ASSIGNMENT') assignmentCount++;
    else emptySlots.push(fs);
  }

  const wantL = Math.ceil(freeSlots.length / 2);
  const wantA = freeSlots.length - wantL;

  for (const fs of emptySlots) {
    let type: ScheduleType;
    if (lms < wantL && assignmentCount < wantA) {
      type = lms <= assignmentCount ? 'LMS' : 'ASSIGNMENT';
    } else if (lms < wantL) {
      type = 'LMS';
    } else if (assignmentCount < wantA) {
      type = 'ASSIGNMENT';
    } else {
      type = lms <= assignmentCount ? 'LMS' : 'ASSIGNMENT';
    }
    const key = `${type}#${semesterId}#${sectionId}#${fs[0]}#${fs[1]}`;
    if (!placedKeys.add(key)) continue;
    if (type === 'LMS') lms++;
    else assignmentCount++;

    const slot = slots.find((s) => s.periodNo === fs[1]);
    if (!slot) continue;
    created.push({
      generationId,
      teachingAssignmentId: null,
      teachingGroupId: null,
      dayOfWeek: fs[0],
      startSlotId: slot._id,
      endSlotId: slot._id,
      startPeriodNo: slot.periodNo,
      endPeriodNo: slot.periodNo,
      scheduleType: type,
      scheduleStatus: 'PENDING',
      meetingType: null,
      courseCode: '',
      courseName: '',
      staffName: '',
      staffIds: [],
      sectionName: sectionId,
      sectionIds: [sectionId],
      semesterId,
      semesterNo: null,
      electiveGroup: null,
    });
  }
}

function fillerTypeAt(
  created: PlacedSchedule[],
  day: number,
  period: number,
  sectionId: string,
  semesterId: string | null,
): ScheduleType | null {
  for (const s of created) {
    if (s.scheduleType === 'COURSE') continue;
    if (s.dayOfWeek === null || s.dayOfWeek === undefined) continue;
    if (
      s.dayOfWeek === day &&
      s.startPeriodNo <= period &&
      s.endPeriodNo >= period &&
      s.sectionIds.includes(sectionId) &&
      s.semesterId === semesterId &&
      (s.scheduleType === 'LMS' || s.scheduleType === 'ASSIGNMENT')
    ) {
      return s.scheduleType;
    }
  }
  return null;
}

// ============================================================================
// Diagnostics for failure
// ============================================================================

function diagnoseUnit(unit: SchedulingUnit, slots: TimeSlotRef[], usedDays: Set<number>, failureReport: string[]): void {
  const sb: string[] = [];
  sb.push(unit.label);
  sb.push(`  Required: ${unit.sessionsPerWeek} session(s) x ${unit.periodsPerSession} period(s)`);
  let anyValid = false;
  for (let day = 1; day <= 5; day++) {
    const dayUsed = usedDays.has(day);
    for (let startIdx = 0; startIdx + unit.periodsPerSession <= slots.length; startIdx++) {
      const startOrder = startIdx + 1;
      const endOrder = startIdx + unit.periodsPerSession;
      const window = `${dayName(day)} P${startOrder}-P${endOrder}`;
      if (dayUsed) {
        sb.push(`  ${window} -> USED_DAY`);
        continue;
      }
      if (!consecutiveSlots(slots, startIdx, unit.periodsPerSession)) {
        sb.push(`  ${window} -> INVALID_CONSECUTIVE_SLOT`);
        continue;
      }
      anyValid = true;
      sb.push(`  ${window} -> VALID`);
    }
  }
  if (!anyValid) {
    sb.push(`  No valid consecutive ${unit.periodsPerSession}-period slot available on any day`);
  }
  failureReport.push(sb.join('\n'));
}

function dayName(d: number): string {
  return ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'][d] ?? `Day${d}`;
}

// ============================================================================
// Utilities
// ============================================================================

function shuffle<T>(arr: T[], nextDouble: () => number): void {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(nextDouble() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
}

/**
 * Score-preserving randomization: shuffles ONLY among adjacent options that
 * share the exact same heuristic score. Never promotes a worse-scoring option
 * above a better-scoring option.
 */
function shuffleWithinScoreTiers(
  orderedOptions: PlacementOption[],
  optionScores: Map<PlacementOption, number>,
  rng: Random,
): void {
  const nextDouble = rng.nextDouble.bind(rng);
  let start = 0;
  while (start < orderedOptions.length) {
    const tierScore = optionScores.get(orderedOptions[start])!;
    let end = start + 1;
    while (end < orderedOptions.length && optionScores.get(orderedOptions[end]) === tierScore) {
      end++;
    }
    if (end - start > 1) {
      for (let i = end - 1; i > start; i--) {
        const j = start + Math.floor(nextDouble() * (i - start + 1));
        const tmp = orderedOptions[i];
        orderedOptions[i] = orderedOptions[j];
        orderedOptions[j] = tmp;
      }
    }
    start = end;
  }
}

/** Generate a deterministic day-order permutation of [1..5] for an attempt. */
function makeDayOrder(rng: Random | null): number[] {
  const days = [1, 2, 3, 4, 5];
  if (rng !== null) {
    shuffle(days, rng.nextDouble.bind(rng));
  }
  return days;
}

// ============================================================================
// Single-pass solve execution (shared by randomized multi-start & fallback)
// ============================================================================

function runSingleSolvePass(
  input: SolverInput,
  allUnits: SchedulingUnit[],
  unitsBySemester: Map<string, SchedulingUnit[]>,
  cfg: ResolvedSolverConfig,
  now: () => number,
  createRandom: (seed: number) => Random,
  passDeadlineMs: number,
  attemptRng: Random | null,
  dayOrder: readonly number[],
): SolverResult {
  const passStartMs = now();
  const solverCtx = new SolverContext(passDeadlineMs, passStartMs, cfg.semesterMaxTimeMs);
  const diag = new SolverDiag();
  const failureReport: string[] = [];
  const created: PlacedSchedule[] = [];
  const grid = new ConflictGrid(cfg.theatreCapacity, cfg.labCapacity);
  const sectionDayLoads = new Map<string, number[]>();
  let aborted = false;

  const theatreBudget = Number.isFinite(cfg.theatreCapacity) ? cfg.theatreCapacity : null;

  let activeGrid = grid;
  const solvePerSemester = (
    targetGrid: ConflictGrid,
    targetDayLoads: Map<string, number[]>,
    targetCreated: PlacedSchedule[],
    targetFailureReport: string[],
  ): boolean => {
    // Solve the most constrained semesters first (most units / most LABs,
    // e.g. Sem-5 with 3 concurrent elective labs) so scarce shared resources
    // (LAB rooms, theatres, shared staff) are allocated to the tightest
    // semester before looser semesters fill them.
    const combinedPeriodsOf = (list: SchedulingUnit[]): number =>
      list
        .filter((u) => u.isCombined())
        .reduce((sum, u) => sum + u.sessionsPerWeek * u.periodsPerSession, 0);
    const orderedSemesters = [...unitsBySemester.entries()].sort((a, b) => {
      const ca = combinedPeriodsOf(a[1]);
      const cb = combinedPeriodsOf(b[1]);
      if (cb !== ca) return cb - ca;
      return b[1].length - a[1].length;
    });
    for (const [semId, semUnits] of orderedSemesters) {
      if (solverCtx.isTimeUp(now)) {
        targetFailureReport.push('Generation time limit reached. Remaining semesters skipped.');
        solverCtx.markTimeout('time_limit');
        diag.pruneCounts.timeLimit++;
        aborted = true;
        return false;
      }

      const sem = input.semesters.get(semId) ?? null;
      const semLabel = sem ? `Sem-${sem.semesterNo}` : semId;
      cfg.onLog?.(`SEMESTER ${semLabel}: ${semUnits.length} scheduling units`);

      const semesterStartedAt = now();
      const nodesBefore = solverCtx.totalNodes;

      if (!checkCapacityPreconditions(semUnits, targetFailureReport)) {
        diag.pruneCounts.capacity++;
        return false;
      }

      const electiveStartedAt = now();
      const electiveDescriptors = enumerateElectiveGroupPatterns(semUnits, targetGrid);
      for (const desc of electiveDescriptors) {
        if (desc.validCandidates.length === 0) {
          targetFailureReport.push(`No valid elective group pattern found for group ${desc.electiveGroup} in section ${desc.sectionId}`);
          diag.pruneCounts.electiveNoPattern++;
          return false;
        }
      }
      electiveDescriptors.sort((a, b) => a.validCandidates.length - b.validCandidates.length);
      diag.electiveSearchMs += now() - electiveStartedAt;

      const ok = tryElectiveGroupCombinations(
        electiveDescriptors, 0, semUnits, input.timeSlots, targetGrid, targetDayLoads,
        solverCtx, cfg, now, createRandom, targetFailureReport, diag, targetCreated, input.generationId,
        'semester', attemptRng, dayOrder,
      );
      diag.semesterTimings.push({
        semester: semLabel,
        units: semUnits.length,
        nodes: solverCtx.totalNodes - nodesBefore,
        elapsedMs: now() - semesterStartedAt,
      });
      if (!ok) {
        aborted = true;
        return false;
      }
    }
    return true;
  };

  if (theatreBudget !== null) {
    const theatreUnits = allUnits.filter(consumesTheatre);
    cfg.onLog?.(
      `THEATRE-AWARE SOLVE: ${theatreUnits.length} combined lecture unit(s), ` +
        `theatre budget ${theatreBudget}`,
    );

    for (const [, semUnits] of unitsBySemester) {
      if (!checkCapacityPreconditions(semUnits, failureReport)) {
        diag.pruneCounts.capacity++;
        return finalize(false, failureReport.join('\n'), solverCtx, diag, created, grid);
      }
    }

    // Fast path: solve semester-by-semester on the shared ConflictGrid (which
    // strictly enforces theatreCapacity, labCapacity, and cross-semester staff
    // claims). Only fall back to the coupled global solve if an earlier
    // semester's theatre/lab choice blocks a later semester.
    const perSemFailure: string[] = [];
    const perSemOk = solvePerSemester(grid, sectionDayLoads, created, perSemFailure);
    if (!perSemOk) {
      created.length = 0;
      sectionDayLoads.clear();
      aborted = false;
      activeGrid = new ConflictGrid(cfg.theatreCapacity, cfg.labCapacity);
      const solveStartedAt = now();
      const nodesBefore = solverCtx.totalNodes;
      const electiveStartedAt = now();
      const electiveDescriptors = enumerateElectiveGroupPatterns(allUnits, activeGrid);
      for (const desc of electiveDescriptors) {
        if (desc.validCandidates.length === 0) {
          failureReport.push(
            `No valid elective group pattern found for group ${desc.electiveGroup} in section ${desc.sectionId}`,
          );
          diag.pruneCounts.electiveNoPattern++;
          return finalize(false, failureReport.join('\n'), solverCtx, diag, created, activeGrid);
        }
      }
      electiveDescriptors.sort((a, b) => a.validCandidates.length - b.validCandidates.length);
      diag.electiveSearchMs += now() - electiveStartedAt;

      const globalConfig: ResolvedSolverConfig = {
        ...cfg,
        maxElectiveCombinationAttempts:
          cfg.maxElectiveCombinationAttempts * Math.max(1, unitsBySemester.size),
      };

      const ok = tryElectiveGroupCombinations(
        electiveDescriptors, 0, allUnits, input.timeSlots, activeGrid, sectionDayLoads,
        solverCtx, globalConfig, now, createRandom, failureReport, diag, created, input.generationId,
        'global', attemptRng, dayOrder,
      );
      diag.semesterTimings.push({
        semester: 'ALL',
        units: allUnits.length,
        nodes: solverCtx.totalNodes - nodesBefore,
        elapsedMs: now() - solveStartedAt,
      });
      if (!ok) {
        return finalize(false, failureReport.join('\n'), solverCtx, diag, created, activeGrid);
      }
    }
  } else {
    const ok = solvePerSemester(grid, sectionDayLoads, created, failureReport);
    if (!ok && !aborted) {
      return finalize(false, failureReport.join('\n'), solverCtx, diag, created, grid);
    }
  }

  if (aborted) {
    return finalize(false, failureReport.join('\n'), solverCtx, diag, created, activeGrid);
  }

  // Fillers
  const gridFreeSlots = new Map<string, [number, number][]>();
  for (const s of created) {
    const semId = s.semesterId;
    if (semId === null) continue;
    for (const sectionId of s.sectionIds) {
      const key = `${semId}|${sectionId}`;
      if (!gridFreeSlots.has(key)) {
        gridFreeSlots.set(key, freeSlotsFor(semId, sectionId, input.timeSlots, created));
      }
    }
  }
  const placedFillers = new Set<string>();
  const fillerOrder = [...gridFreeSlots.entries()]
    .sort((a, b) => a[1].length - b[1].length)
    .map(([k]) => k);
  for (const key of fillerOrder) {
    const [semId, sectionId] = key.split('|');
    placeSectionSpecial(
      input.generationId,
      semId,
      sectionId,
      gridFreeSlots.get(key)!,
      input.timeSlots,
      created,
      placedFillers,
    );
  }

  diag.placements = created.filter((s) => s.scheduleType === 'COURSE').length;
  return finalize(true, '', solverCtx, diag, created, activeGrid);
}

// ============================================================================
// Public entry point
// ============================================================================

export function solveTimetable(input: SolverInput, config: SolverConfig = {}): SolverResult {
  const cfg: ResolvedSolverConfig = { ...DEFAULT_CONFIG, ...config };
  const now = cfg.clock;
  const createRandom = cfg.createRandom;

  const startTimeMs = now();
  const generationDeadlineMs = startTimeMs + cfg.generationMaxTimeMs;
  const solverCtx = new SolverContext(generationDeadlineMs, startTimeMs, cfg.semesterMaxTimeMs);
  const diag = new SolverDiag();
  const failureReport: string[] = [];
  const created: PlacedSchedule[] = [];

  // Pure in-memory validation (no DB).
  const validationErrors = validateSolverInput(input);
  if (validationErrors.length > 0) {
    return finalize(false, validationErrors.join('\n'), solverCtx, diag, created);
  }

  const allUnits = buildUnitsForInput(input);

  const unitsBySemester = new Map<string, SchedulingUnit[]>();
  for (const u of allUnits) {
    const semId = u.semesterId ?? '';
    const arr = unitsBySemester.get(semId) ?? [];
    arr.push(u);
    unitsBySemester.set(semId, arr);
  }

  if (allUnits.length === 0) {
    failureReport.push('No courses or teaching assignments found for the selected term, semesters and sections');
    return finalize(false, failureReport.join('\n'), solverCtx, diag, created);
  }

  // Unseeded calls (e.g., existing deterministic unit tests) run a single
  // canonical deterministic pass with zero randomization.
  if (!isValidSeed(cfg.randomSeed)) {
    const res = runSingleSolvePass(
      input,
      allUnits,
      unitsBySemester,
      cfg,
      now,
      createRandom,
      generationDeadlineMs,
      null,
      DEFAULT_DAY_ORDER,
    );
    res.diagnostics.attemptDiagnostics = [
      {
        attemptIndex: 0,
        mode: 'deterministic_fallback',
        seed: null,
        ok: res.ok,
        nodes: res.diagnostics.totalNodes,
        backtracks: res.diagnostics.backtracks,
        elapsedMs: now() - startTimeMs,
        failureReason: res.ok ? null : res.failureReport,
      },
    ];
    res.diagnostics.selectedAttemptIndex = res.ok ? 0 : null;
    res.diagnostics.selectedSeed = null;
    return res;
  }

  // Bounded multi-start randomized search (+ Phase 29 history-aware novelty loop).
  // Each randomized attempt receives a deterministic 32-bit seed derived from
  // (randomSeed, attemptIndex), a bounded node budget (default 1,000 nodes),
  // and a bounded time slice so no single pathological seed can consume the
  // overall worker budget.
  const generationSeed = cfg.randomSeed >>> 0;
  const enforceNovelty = Boolean(cfg.enforceNovelty);
  const noveltyThreshold = cfg.noveltyThresholdPercent;
  const noveltyHistory = cfg.noveltyHistory ?? cfg.referenceSchedules ?? [];
  const historyIdentitySet = new Set<string>();
  if (enforceNovelty) {
    for (const histRows of noveltyHistory) {
      if (Array.isArray(histRows) && histRows.length > 0) {
        try {
          historyIdentitySet.add(computeStructuralIdentityV1(histRows).identity);
        } catch {
          // ignore non-hashable entries
        }
      }
    }
  }

  const numRandomized = Math.max(
    0,
    Math.floor(enforceNovelty ? cfg.noveltyMaxAttempts : cfg.randomizedAttempts),
  );
  const randomizedMaxNodes = Math.max(
    1,
    Math.min(cfg.maxNodesPerAttempt, Math.floor(cfg.randomizedAttemptMaxNodes)),
  );

  const attemptDiagnostics: SolverAttemptDiagnostic[] = [];
  const validCandidates: Array<{
    attemptIndex: number;
    seed: number | null;
    result: Extract<SolverResult, { ok: true }>;
    totalInternalGaps: number;
    maxPeriodsInDay: number;
    noveltyPercent: number;
  }> = [];
  let noveltyRejectedCount = 0;

  for (let i = 0; i < numRandomized; i++) {
    const remainingMs = generationDeadlineMs - now();
    if (remainingMs <= 50) break;

    const attemptSeed = deriveAttemptSeed(generationSeed, i);
    const attemptRng = createRandom(attemptSeed);
    const dayOrder = makeDayOrder(attemptRng);

    // Allocate a bounded slice of remaining overall budget per randomized pass
    // so deterministic fallback or remaining attempts always retain budget.
    const remainingAttempts = Math.max(1, numRandomized - i + (enforceNovelty ? 0 : 1));
    const sliceRatio = enforceNovelty ? Math.min(0.25, 1 / remainingAttempts + 0.05) : 0.25;
    const passBudgetMs = Math.max(
      250,
      Math.min(remainingMs, Math.floor(remainingMs * sliceRatio)),
    );
    const passDeadlineMs = Math.min(generationDeadlineMs, now() + passBudgetMs);
    const passCfg: ResolvedSolverConfig = {
      ...cfg,
      maxNodesPerAttempt: randomizedMaxNodes,
      maxSolveAttempts: 1,
      semesterMaxTimeMs: Math.min(cfg.semesterMaxTimeMs, passBudgetMs),
    };

    const t0 = now();
    const res = runSingleSolvePass(
      input,
      allUnits,
      unitsBySemester,
      passCfg,
      now,
      createRandom,
      passDeadlineMs,
      attemptRng,
      dayOrder,
    );
    const elapsedMs = now() - t0;

    if (res.ok) {
      const quality = measureSoftQuality(res.schedules);
      let noveltyPercent = 100;
      let rejectedReason: string | null = null;

      if (noveltyHistory.length > 0) {
        if (enforceNovelty) {
          let candIdentity: string | null = null;
          try {
            candIdentity = computeStructuralIdentityV1(res.schedules).identity;
          } catch {
            rejectedReason = 'invalid_identity';
          }
          if (!rejectedReason && candIdentity && historyIdentitySet.has(candIdentity)) {
            rejectedReason = 'exact_duplicate';
            noveltyPercent = 0;
          }
        }
        if (!rejectedReason) {
          let minRefDiff = Infinity;
          for (const ref of noveltyHistory) {
            const diff = compareSchedules(res.schedules, ref);
            if (diff.structuralChangedPercent < minRefDiff) {
              minRefDiff = diff.structuralChangedPercent;
            }
          }
          noveltyPercent = Number.isFinite(minRefDiff) ? minRefDiff : 0;
          if (enforceNovelty && noveltyPercent < noveltyThreshold) {
            rejectedReason = 'below_minimum_distance';
          }
        }
      }

      if (rejectedReason) {
        noveltyRejectedCount++;
        attemptDiagnostics.push({
          attemptIndex: i,
          mode: 'randomized',
          seed: attemptSeed,
          ok: false,
          nodes: res.diagnostics.totalNodes,
          backtracks: res.diagnostics.backtracks,
          elapsedMs,
          totalInternalGaps: quality.totalInternalGaps,
          noveltyPercent,
          failureReason: rejectedReason,
        });
        continue;
      }

      attemptDiagnostics.push({
        attemptIndex: i,
        mode: 'randomized',
        seed: attemptSeed,
        ok: true,
        nodes: res.diagnostics.totalNodes,
        backtracks: res.diagnostics.backtracks,
        elapsedMs,
        totalInternalGaps: quality.totalInternalGaps,
        noveltyPercent,
        failureReason: null,
      });
      validCandidates.push({
        attemptIndex: i,
        seed: attemptSeed,
        result: res,
        totalInternalGaps: quality.totalInternalGaps,
        maxPeriodsInDay: quality.maxPeriodsInDay,
        noveltyPercent,
      });

      // Under strict novelty enforcement, return immediately once a valid
      // structurally novel candidate is found (keeping median runtime low).
      if (enforceNovelty) {
        res.diagnostics.attemptDiagnostics = attemptDiagnostics;
        res.diagnostics.selectedAttemptIndex = i;
        res.diagnostics.selectedSeed = attemptSeed;
        res.diagnostics.totalSolveAttempts = attemptDiagnostics.length;
        return res;
      }
    } else {
      attemptDiagnostics.push({
        attemptIndex: i,
        mode: 'randomized',
        seed: attemptSeed,
        ok: false,
        nodes: res.diagnostics.totalNodes,
        backtracks: res.diagnostics.backtracks,
        elapsedMs,
        failureReason: res.diagnostics.timeoutReason ?? res.failureReport,
      });
    }
  }

  // If randomized attempts produced valid candidates, pick the best one
  // balancing soft quality (primary) and structural novelty (secondary, never
  // sacrificing essential timetable quality).
  if (validCandidates.length > 0) {
    const bestGaps = Math.min(...validCandidates.map((c) => c.totalInternalGaps));
    const bestMaxPeriods = Math.min(...validCandidates.map((c) => c.maxPeriodsInDay));
    const qualityAcceptable = validCandidates.filter(
      (c) => c.totalInternalGaps <= bestGaps + 2 && c.maxPeriodsInDay <= bestMaxPeriods,
    );
    const pool = qualityAcceptable.length > 0 ? qualityAcceptable : validCandidates;

    const hasRefs = noveltyHistory.length > 0;
    pool.sort((a, b) => {
      if (hasRefs && b.noveltyPercent !== a.noveltyPercent) {
        return b.noveltyPercent - a.noveltyPercent;
      }
      if (a.totalInternalGaps !== b.totalInternalGaps) {
        return a.totalInternalGaps - b.totalInternalGaps;
      }
      return a.attemptIndex - b.attemptIndex;
    });

    const winner = pool[0];
    winner.result.diagnostics.attemptDiagnostics = attemptDiagnostics;
    winner.result.diagnostics.selectedAttemptIndex = winner.attemptIndex;
    winner.result.diagnostics.selectedSeed = winner.seed;
    winner.result.diagnostics.totalSolveAttempts = attemptDiagnostics.length;
    return winner.result;
  }

  // Deterministic fallback:
  // - When `enforceNovelty` is false (or history is empty), fallback guarantees
  //   a solvable schedule is never lost to randomization.
  // - When `enforceNovelty` is true and history is non-empty, deterministic
  //   fallback is ONLY accepted if it ALSO satisfies exact uniqueness and
  //   >= noveltyThresholdPercent; otherwise we fail closed explicitly with
  //   `novelty_unavailable` or `search_budget_exhausted` (never claiming no
  //   feasible novel schedule exists).
  const fallbackIndex = attemptDiagnostics.length;
  const fbStart = now();
  const fallbackRes = runSingleSolvePass(
    input,
    allUnits,
    unitsBySemester,
    cfg,
    now,
    createRandom,
    generationDeadlineMs,
    null,
    DEFAULT_DAY_ORDER,
  );
  const fbElapsed = now() - fbStart;

  if (fallbackRes.ok && enforceNovelty && noveltyHistory.length > 0) {
    let fbReject: string | null = null;
    let fbNovelty = 0;
    try {
      const fbId = computeStructuralIdentityV1(fallbackRes.schedules).identity;
      if (historyIdentitySet.has(fbId)) {
        fbReject = 'exact_duplicate';
      } else {
        fbNovelty = Math.min(
          ...noveltyHistory.map((h) => compareSchedules(fallbackRes.schedules, h).structuralChangedPercent),
        );
        if (fbNovelty < noveltyThreshold) {
          fbReject = 'below_minimum_distance';
        }
      }
    } catch {
      fbReject = 'invalid_identity';
    }

    if (fbReject) {
      noveltyRejectedCount++;
      attemptDiagnostics.push({
        attemptIndex: fallbackIndex,
        mode: 'deterministic_fallback',
        seed: null,
        ok: false,
        nodes: fallbackRes.diagnostics.totalNodes,
        backtracks: fallbackRes.diagnostics.backtracks,
        elapsedMs: fbElapsed,
        noveltyPercent: fbNovelty,
        failureReason: fbReject,
      });
      const errorCode = noveltyRejectedCount > 0 ? 'novelty_unavailable' : 'search_budget_exhausted';
      const failedResult = finalize(
        false,
        `${errorCode}: no candidate satisfied >= ${noveltyThreshold}% structural novelty within ${attemptDiagnostics.length} bounded attempts (search exhaustion does not prove no feasible novel timetable exists).`,
        solverCtx,
        diag,
        [],
      );
      failedResult.diagnostics.attemptDiagnostics = attemptDiagnostics;
      failedResult.diagnostics.selectedAttemptIndex = null;
      failedResult.diagnostics.selectedSeed = null;
      failedResult.diagnostics.totalSolveAttempts = attemptDiagnostics.length;
      return failedResult;
    }
  }

  attemptDiagnostics.push({
    attemptIndex: fallbackIndex,
    mode: 'deterministic_fallback',
    seed: null,
    ok: fallbackRes.ok,
    nodes: fallbackRes.diagnostics.totalNodes,
    backtracks: fallbackRes.diagnostics.backtracks,
    elapsedMs: fbElapsed,
    totalInternalGaps: fallbackRes.ok
      ? measureSoftQuality(fallbackRes.schedules).totalInternalGaps
      : undefined,
    failureReason: fallbackRes.ok ? null : fallbackRes.failureReport,
  });

  if (!fallbackRes.ok && enforceNovelty) {
    const errorCode = noveltyRejectedCount > 0 ? 'novelty_unavailable' : 'search_budget_exhausted';
    const exhausted = finalize(
      false,
      `${errorCode}: search budget exhausted across ${attemptDiagnostics.length} bounded attempts without finding a novel schedule (this does not prove no feasible novel timetable exists).`,
      solverCtx,
      diag,
      [],
    );
    exhausted.diagnostics.attemptDiagnostics = attemptDiagnostics;
    exhausted.diagnostics.selectedAttemptIndex = null;
    exhausted.diagnostics.selectedSeed = null;
    exhausted.diagnostics.totalSolveAttempts = attemptDiagnostics.length;
    return exhausted;
  }

  fallbackRes.diagnostics.attemptDiagnostics = attemptDiagnostics;
  fallbackRes.diagnostics.selectedAttemptIndex = fallbackRes.ok ? fallbackIndex : null;
  fallbackRes.diagnostics.selectedSeed = null;
  fallbackRes.diagnostics.totalSolveAttempts = attemptDiagnostics.length;
  return fallbackRes;
}

function finalize(
  ok: boolean,
  failureReport: string,
  solverCtx: SolverContext,
  diag: SolverDiag,
  created: PlacedSchedule[],
  grid?: ConflictGrid,
): SolverResult {
  if (grid) diag.canPlaceCalls = grid.canPlaceCallCount;
  const diagnostics: SolverDiagnostics = {
    electiveCombos: solverCtx.electiveCombos,
    totalSolveAttempts: solverCtx.totalSolveAttempts,
    totalNodes: solverCtx.totalNodes,
    forwardCheckPrunes: diag.forwardCheckPrunes,
    cacheHits: diag.cacheHits,
    cacheMisses: diag.cacheMisses,
    mrvCalls: diag.mrvCalls,
    canPlaceCalls: diag.canPlaceCalls,
    maxDepth: diag.depthMax,
    placements: diag.placements,
    backtracks: diag.backtracks,
    candidateEvaluations: diag.candidateEvaluations,
    pruneCounts: { ...diag.pruneCounts },
    semesterTimings: diag.semesterTimings.map((t) => ({ ...t })),
    electiveSearchMs: diag.electiveSearchMs,
    timeoutReason: solverCtx.timeoutReason ?? diag.timeoutReason,
    lastDeadEnd: [...diag.lastDeadEnd],
    lastPrune: diag.lastPrune ? { ...diag.lastPrune } : null,
  };
  if (ok) {
    return { ok: true, schedules: created, diagnostics };
  }
  // A failure must always explain itself.
  let message =
    failureReport.trim().length > 0
      ? failureReport
      : diag.lastDeadEnd.length > 0
        ? diag.lastDeadEnd.join('\n')
        : 'No valid timetable exists for the given constraints (the selected scope cannot be scheduled under the current hard rules).';
  // A search that ran out of budget is NOT a proof of impossibility. Say so,
  // otherwise the operator is told that the scope is unschedulable when the
  // real cause was the solver budget.
  const timeoutReason = solverCtx.timeoutReason ?? diag.timeoutReason;
  if (timeoutReason === 'time_limit' || timeoutReason === 'node_limit') {
    message +=
      timeoutReason === 'time_limit'
        ? '\nThe solver reached the generation time limit before it could finish the search. ' +
          'This is not a proof that the scope is unschedulable — try a smaller scope or raise the solver time budget.'
        : '\nThe solver reached its node limit before it could finish the search. ' +
          'This is not a proof that the scope is unschedulable — try a smaller scope or raise the solver node budget.';
  }
  return { ok: false, failureReport: message, diagnostics };
}
