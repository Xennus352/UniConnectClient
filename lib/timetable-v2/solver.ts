import crypto from 'crypto';
import {
  formatDurationsPattern,
  selectSeededUnitDistributions,
  validateCmrRecord,
  type FlexibleDistributionUnitInput,
} from './cmr-distribution';
import { validateCombinedClassRecord } from './combined-class';
import {
  getValidStartPeriods,
  V2_MAX_LAB_BLOCKS_PER_ROOM_PER_WEEK,
  V2_TEACHING_DAYS,
} from './constraints';
import {
  checkV2Novelty,
  computeV2StructuralIdentity,
  V2_NOVELTY_THRESHOLD,
} from './novelty-gate';
import { allocateV2Rooms, type V2UnallocatedSession } from './room-allocation';
import { placeResidualActivities } from './residual-activities';
import { mergeAssignedLecturers, validateTeachingAssignmentInput } from './teaching-assignment';
import { isConfirmedPhysicsCourse } from './teaching-assignment-rules';
import {
  createSeededRng,
  seededShuffle,
  type V2CombinedClass,
  type V2CourseMeetingRequirement,
  type V2DistributionSummary,
  type V2ElectiveBlock,
  type V2MeetingType,
  type V2ResidualPlacementResult,
  type V2ResidualRequirement,
  type V2RoomRef,
  type V2ScheduledSession,
  type V2SectionRoomRef,
  type V2SolverDiagnostics,
  type V2SolverOutcome,
  type V2TeachingAssignment,
  type V2ValidationIssue,
  type V2ValidationReport,
} from './types';
import { validateV2Timetable } from './validation';

export interface SolveTimetableV2Input {
  generationId?: string;
  semesterId: string;
  semesterNo: number;
  cmrs: readonly V2CourseMeetingRequirement[];
  combinedClasses: readonly V2CombinedClass[];
  /** Phase 2.5: Active Elective Blocks (scheduled as ONE shared block per section, never triple-counted). */
  electiveBlocks?: readonly V2ElectiveBlock[];
  teachingAssignments: readonly V2TeachingAssignment[];
  rooms: readonly V2RoomRef[];
  sectionRooms: readonly V2SectionRoomRef[];
  /** Previous V2 generations ONLY (never V1) for novelty enforcement. */
  previousV2History?: readonly { structuralIdentity: string; structuralEntries: string[] }[];
  /** Phase 2.6: Other semesters' active V2 sessions for global cross-semester lecturer & room conflict avoidance. */
  externalSessions?: readonly V2ScheduledSession[];
  /** Phase 2.6: When true, runs Stage 3-5 residual LMS/Assignment placement strictly into free cells after academic validation. */
  includeResidualActivities?: boolean;
  /** Phase 2.6: Optional explicit LMS/Assignment period counts per section (defaults to balanced free-cell split). */
  residualRequirements?: readonly V2ResidualRequirement[];
  randomSeed?: number;
  maxAttempts?: number;
  maxNodesPerAttempt?: number;
  noveltyThreshold?: number;
}

export interface SolveTimetableV2Success {
  ok: true;
  outcome: 'SUCCESS';
  generationId: string;
  randomSeed: number;
  sessions: V2ScheduledSession[];
  /** Phase 2.6: Required academic sessions placed in Stage 1 (before residual LMS/Assignment). */
  academicSessions?: V2ScheduledSession[];
  /** Phase 2.6: Residual LMS/Assignment sessions placed in Stage 4 strictly into free cells. */
  residualSessions?: V2ScheduledSession[];
  /** Phase 2.6: Detailed residual placement summary and any shortage diagnostics. */
  residualPlacement?: V2ResidualPlacementResult;
  structuralIdentity: string;
  structuralEntries: string[];
  noveltyScore: number;
  validationReport: V2ValidationReport;
  distributionSummary: V2DistributionSummary;
  diagnostics: V2SolverDiagnostics;
  attemptsUsed: number;
}

export interface SolveTimetableV2Failure {
  ok: false;
  outcome: Exclude<V2SolverOutcome, 'SUCCESS'>;
  generationId: string;
  randomSeed: number;
  reasonCode: string;
  message: string;
  issues: V2ValidationIssue[];
  diagnostics: V2SolverDiagnostics;
  attemptsUsed: number;
}

export type SolveTimetableV2Result = SolveTimetableV2Success | SolveTimetableV2Failure;

interface ElectiveAlternativeTaskInfo {
  courseId: string;
  courseCode: string;
  courseName: string;
  staffIds: string[];
  staffNames: string[];
}

interface SessionTask {
  unitKey: string;
  courseId: string;
  courseCode: string;
  courseName: string;
  semesterId: string;
  semesterNo: number;
  sectionIds: string[];
  sectionNames: string[];
  combinedClassId: string | null;
  combinedSectionsLabel: string | null;
  electiveBlockId?: string | null;
  electiveBlockName?: string | null;
  electiveAlternatives?: ElectiveAlternativeTaskInfo[];
  /** Number of concurrent rooms of this type required (1 normally, alternatives.length for Elective Block) */
  roomSlotsRequired: number;
  staffIds: string[];
  staffNames: string[];
  meetingType: V2MeetingType;
  weeklySessionFrequency: number;
  totalWeeklyPeriods: number;
  periodsPerSession: 1 | 2;
  selectedDistribution: string;
  sessionOrdinal: number;
  priorityBucket: number;
}

interface PendingUnitSpec {
  unitKey: string;
  cmr: V2CourseMeetingRequirement;
  sectionIds: string[];
  sectionNames: string[];
  combinedClassId: string | null;
  electiveBlockId?: string | null;
  electiveBlockName?: string | null;
  electiveAlternatives?: ElectiveAlternativeTaskInfo[];
  roomSlotsRequired: number;
  staffIds: string[];
  staffNames: string[];
}

function buildV2SessionTasks(
  input: SolveTimetableV2Input,
  seed: number,
): {
  tasks: SessionTask[];
  issues: V2ValidationIssue[];
  distributionSummary: V2DistributionSummary;
} {
  const emptySummary: V2DistributionSummary = {
    totalSessions: 0,
    twoPeriodSessions: 0,
    onePeriodSessions: 0,
    twoPeriodRatio: 0,
    flexibleLectureSessions: 0,
    flexibleLectureTwoPeriodSessions: 0,
    flexibleLectureOnePeriodSessions: 0,
    flexibleLectureTwoPeriodRatio: 0,
    mandatoryLabSessions: 0,
    mandatoryLabTwoPeriodSessions: 0,
    mandatoryLabTwoPeriodRatio: 0,
    softTargetStatus: 'NO_FLEXIBLE_UNITS',
    unitDistributions: {},
  };
  const issues: V2ValidationIssue[] = [];
  const tasks: SessionTask[] = [];

  for (const cmr of input.cmrs) {
    issues.push(...validateCmrRecord(cmr));
  }
  for (const cc of input.combinedClasses) {
    issues.push(...validateCombinedClassRecord(cc, [...input.rooms]));
  }
  for (const ta of input.teachingAssignments) {
    issues.push(
      ...validateTeachingAssignmentInput({
        courseId: ta.courseId,
        courseCode: ta.courseCode,
        semesterId: ta.semesterId,
        semesterNo: ta.semesterNo,
        sectionId: ta.sectionId,
        sectionName: ta.sectionName,
        staffIds: ta.staffIds,
      }),
    );
  }
  if (issues.length > 0) return { tasks: [], issues, distributionSummary: emptySummary };

  // Group TAs by courseId
  const tasByCourse = new Map<string, V2TeachingAssignment[]>();
  for (const ta of input.teachingAssignments) {
    if (ta.semesterId !== input.semesterId) continue;
    const list = tasByCourse.get(ta.courseId) ?? [];
    list.push(ta);
    tasByCourse.set(ta.courseId, list);
  }

  // Group Combined Classes (strictly LECTURE only) by courseId
  const ccsByCourse = new Map<string, V2CombinedClass[]>();
  for (const cc of input.combinedClasses) {
    if (cc.semesterId !== input.semesterId) continue;
    const list = ccsByCourse.get(cc.courseId) ?? [];
    list.push(cc);
    ccsByCourse.set(cc.courseId, list);
  }

  // Process section-specific CMRs BEFORE course-wide CMRs so section overrides take priority!
  const semCmrs = input.cmrs
    .filter((c) => c.semesterId === input.semesterId)
    .sort((a, b) => (a.sectionId ? 0 : 1) - (b.sectionId ? 0 : 1));
  if (semCmrs.length === 0) {
    issues.push({
      code: 'NO_CMR_CONFIGURED',
      category: 'CMR',
      message: `No V2 Course Meeting Requirements configured for Semester ${input.semesterNo}`,
      semesterNo: input.semesterNo,
    });
    return { tasks: [], issues, distributionSummary: emptySummary };
  }

  const emittedUnitKeys = new Set<string>();
  const pendingUnits: PendingUnitSpec[] = [];

  const registerUnit = (
    cmr: V2CourseMeetingRequirement,
    sectionIds: string[],
    sectionNames: string[],
    combinedClassId: string | null,
    staffIds: string[],
    staffNames: string[],
    electiveOpts?: {
      electiveBlockId: string;
      electiveBlockName: string;
      electiveAlternatives: ElectiveAlternativeTaskInfo[];
      roomSlotsRequired: number;
    },
  ) => {
    const sortedSecs = [...sectionIds].sort();
    const unitKey = electiveOpts
      ? `EB:${electiveOpts.electiveBlockId}|${cmr.semesterId}|${sortedSecs.join('+')}|${cmr.meetingType}`
      : `${cmr.courseId}|${cmr.semesterId}|${sortedSecs.join('+')}|${cmr.meetingType}`;
    if (emittedUnitKeys.has(unitKey)) return;
    emittedUnitKeys.add(unitKey);
    pendingUnits.push({
      unitKey,
      cmr,
      sectionIds: sortedSecs,
      sectionNames: [...sectionNames].sort(),
      combinedClassId,
      electiveBlockId: electiveOpts?.electiveBlockId ?? null,
      electiveBlockName: electiveOpts?.electiveBlockName ?? null,
      electiveAlternatives: electiveOpts?.electiveAlternatives,
      roomSlotsRequired: electiveOpts?.roomSlotsRequired ?? 1,
      staffIds,
      staffNames,
    });
  };

  // Phase 2.5: Register Active Elective Blocks FIRST (1 logical unit per section; 0 double-counting of alternatives)
  const activeElectiveBlocks = (input.electiveBlocks ?? []).filter(
    (b) => b.status === 'active' && b.semesterId === input.semesterId,
  );
  const electiveCoveredKeys = new Set<string>(); // "courseId|meetingType"
  for (const block of activeElectiveBlocks) {
    for (const alt of block.alternatives) {
      electiveCoveredKeys.add(`${alt.courseId}|${block.meetingType}`);
    }
    const syntheticCmr: V2CourseMeetingRequirement = {
      _id: `eb-cmr-${block._id}`,
      courseId: block._id,
      courseCode: block.blockCode,
      courseName: block.name,
      semesterId: block.semesterId,
      semesterNo: block.semesterNo,
      sectionId: null,
      sectionName: null,
      meetingType: block.meetingType,
      totalWeeklyPeriods: block.requiredPeriods,
      resolvedDistribution:
        block.meetingType === 'LAB'
          ? [{ sessionsPerWeek: Math.floor(block.requiredPeriods / 2), periodsPerSession: 2 }]
          : [{ sessionsPerWeek: Math.floor(block.requiredPeriods / 2), periodsPerSession: 2 }],
      distributionSource: 'AUTO',
      flexibleDistribution: block.meetingType !== 'LAB',
      combinedEligible: false,
      roomTypeRequirement: block.meetingType === 'LAB' ? 'LAB' : 'CLASS',
      createdAt: block.createdAt,
      updatedAt: block.updatedAt,
    };

    for (let i = 0; i < block.sectionIds.length; i++) {
      const secId = block.sectionIds[i];
      const secName = block.sectionNames[i] ?? secId;
      const altInfos: ElectiveAlternativeTaskInfo[] = [];
      const unionStaff = new Map<string, string>();
      for (const alt of block.alternatives) {
        const altTa = (tasByCourse.get(alt.courseId) ?? []).find((t) => t.sectionId === secId);
        const sIds = altTa ? [...altTa.staffIds].sort() : [];
        const sNames = altTa ? sIds.map((id) => altTa.staffNames[altTa.staffIds.indexOf(id)] ?? id) : [];
        sIds.forEach((id, idx) => unionStaff.set(id, sNames[idx] ?? id));
        altInfos.push({
          courseId: alt.courseId,
          courseCode: alt.courseCode,
          courseName: alt.courseName,
          staffIds: sIds,
          staffNames: sNames,
        });
      }
      const allStaffIds = [...unionStaff.keys()].sort();
      const allStaffNames = allStaffIds.map((id) => unionStaff.get(id) ?? id);
      registerUnit(
        syntheticCmr,
        [secId],
        [secName],
        null,
        allStaffIds,
        allStaffNames,
        {
          electiveBlockId: block._id,
          electiveBlockName: block.name,
          electiveAlternatives: altInfos,
          roomSlotsRequired: Math.max(1, block.alternatives.length),
        },
      );
    }
  }

  for (const cmr of semCmrs) {
    // Skip CMRs already represented inside an active Elective Block (prevents 12p triple-counting!)
    if (electiveCoveredKeys.has(`${cmr.courseId}|${cmr.meetingType}`)) continue;
    const courseTas = tasByCourse.get(cmr.courseId) ?? [];
    const courseCcs = ccsByCourse.get(cmr.courseId) ?? [];

    // 1. Combined LECTURE units (strictly LECTURE only; never LAB/PRACTICAL/LISTENING)
    const coveredByCombined = new Set<string>();
    const isPhysics = isConfirmedPhysicsCourse(cmr.courseId, cmr.courseCode);
    if (cmr.meetingType === 'LECTURE' && !cmr.sectionId) {
      for (const cc of courseCcs) {
        if (cc.meetingType !== 'LECTURE') continue;
        const memberTas = courseTas.filter((ta) => cc.sectionIds.includes(ta.sectionId));
        // Phase 2.3 Rule C: If Physics has explicit/component LECTURE ownership, use LECTURE component owners only
        const compLectureTas = isPhysics
          ? memberTas
              .map((ta) => ta.componentAssignments?.LECTURE)
              .filter((x): x is { staffIds: string[]; staffNames: string[] } => Boolean(x && x.staffIds.length > 0))
          : [];
        const merged =
          compLectureTas.length > 0
            ? mergeAssignedLecturers(
                [],
                compLectureTas.flatMap((c) => c.staffIds),
                compLectureTas.flatMap((c) => c.staffNames),
              )
            : mergeAssignedLecturers(memberTas, cc.staffIds, cc.staffNames);
        if (merged.staffIds.length === 0) {
          issues.push({
            code: 'COMBINED_NO_LECTURER',
            category: 'TEACHING_ASSIGNMENT',
            message: `Combined Lecture ${cmr.courseCode} has no assigned lecturer`,
            courseCode: cmr.courseCode,
          });
          continue;
        }
        for (const secId of cc.sectionIds) coveredByCombined.add(secId);
        registerUnit(
          cmr,
          cc.sectionIds,
          cc.sectionNames,
          cc._id,
          merged.staffIds,
          merged.staffNames,
        );
      }
    }

    // 2. Section-specific units (for non-combined lectures, AND always for LAB/PRACTICAL/LISTENING)
    const targetTas = cmr.sectionId
      ? courseTas.filter((ta) => ta.sectionId === cmr.sectionId)
      : courseTas.filter((ta) => !coveredByCombined.has(ta.sectionId));

    if (targetTas.length === 0 && cmr.meetingType !== 'LECTURE' && courseCcs.length > 0) {
      for (const cc of courseCcs) {
        for (let i = 0; i < cc.sectionIds.length; i++) {
          const secId = cc.sectionIds[i];
          if (cmr.sectionId && cmr.sectionId !== secId) continue;
          const secName = cc.sectionNames[i] ?? secId;
          registerUnit(cmr, [secId], [secName], null, cc.staffIds, cc.staffNames);
        }
      }
      continue;
    }

    for (const ta of targetTas) {
      // Phase 2.3 Rule C: Respect component-level ownership (e.g. Physics LECTURE vs PRACTICAL)
      const compOwner = ta.componentAssignments?.[cmr.meetingType];
      const merged =
        compOwner && compOwner.staffIds.length > 0
          ? mergeAssignedLecturers([], compOwner.staffIds, compOwner.staffNames)
          : mergeAssignedLecturers([ta]);
      registerUnit(
        cmr,
        [ta.sectionId],
        [ta.sectionName],
        null,
        merged.staffIds,
        merged.staffNames,
      );
    }
  }

  // Phase 2: Select seeded flexible session distributions across all units (70-75% 2p soft target,
  // strictly 2p for LAB, manual locked respected when flexibleDistribution === false).
  const flexInputs: FlexibleDistributionUnitInput[] = pendingUnits.map((u) => ({
    unitKey: u.unitKey,
    meetingType: u.cmr.meetingType,
    totalWeeklyPeriods: u.cmr.totalWeeklyPeriods,
    flexible:
      u.cmr.meetingType !== 'LAB' &&
      (u.cmr.flexibleDistribution === true || u.cmr.distributionSource === 'AUTO'),
    lockedSlices: u.cmr.resolvedDistribution,
  }));

  const selected = selectSeededUnitDistributions(flexInputs, seed);

  // Phase 2.5 / 2.10 Mathematical 2p Ceiling:
  // - Non-LAB 2p sessions cannot cross lunch (P3-P4), so at most 10 non-LAB 2p sessions/week per section or lecturer.
  // - Total 2p sessions (including LABs, which MAY use P3-P4) cannot exceed 15/week (3 disjoint 2p blocks/day × 5 days).
  // If flexible distribution exceeds either ceiling, split flexible non-LAB 2p -> 1+1
  // (keeping durs.length <= 5 days so MAX_ONE_SESSION_PER_UNIT_PER_DAY is preserved, and never touching mandatory LAB 2p).
  const MAX_NON_LAB_2P_PER_WEEK = 10;
  const MAX_TOTAL_2P_PER_WEEK = V2_MAX_LAB_BLOCKS_PER_ROOM_PER_WEEK; // 15
  const flexByKey = new Map(flexInputs.map((f) => [f.unitKey, f.flexible]));
  const capRng = createSeededRng(seed ^ 0x51a7c21b);
  let adjusted = true;
  while (adjusted) {
    adjusted = false;
    const secNonLab2p = new Map<string, number>();
    const secTotal2p = new Map<string, number>();
    const staffNonLab2p = new Map<string, number>();
    const staffTotal2p = new Map<string, number>();
    for (const u of pendingUnits) {
      const durs = selected.durationsByUnit.get(u.unitKey) ?? [];
      const c2 = durs.filter((d) => d === 2).length;
      if (c2 === 0) continue;
      const isLab = u.cmr.meetingType === 'LAB';
      for (const s of u.sectionIds) {
        secTotal2p.set(s, (secTotal2p.get(s) ?? 0) + c2);
        if (!isLab) secNonLab2p.set(s, (secNonLab2p.get(s) ?? 0) + c2);
      }
      for (const st of u.staffIds) {
        staffTotal2p.set(st, (staffTotal2p.get(st) ?? 0) + c2);
        if (!isLab) staffNonLab2p.set(st, (staffNonLab2p.get(st) ?? 0) + c2);
      }
    }
    const overSec =
      [...secNonLab2p.entries()].find(([, c]) => c > MAX_NON_LAB_2P_PER_WEEK)?.[0] ??
      [...secTotal2p.entries()].find(([, c]) => c > MAX_TOTAL_2P_PER_WEEK)?.[0];
    const overStaff = overSec
      ? undefined
      : ([...staffNonLab2p.entries()].find(([, c]) => c > MAX_NON_LAB_2P_PER_WEEK)?.[0] ??
        [...staffTotal2p.entries()].find(([, c]) => c > MAX_TOTAL_2P_PER_WEEK)?.[0]);

    // Also check Combined-group + single-lecturer 2p feasibility:
    // Every 2p Combined Lecture covering section set S consumes 1 of the 10 non-lunch half-days for ALL sections in S.
    // Non-LAB 2p tasks share the 10 half-days (combined2p + nonLab2p <= 10); total 2p tasks (incl. LAB) <= 15.
    let overCombUnits: Set<string> | null = null;
    if (!overSec && !overStaff) {
      const combGroups = new Map<string, { secSet: Set<string>; comb2p: number; unitKeys: Set<string> }>();
      for (const u of pendingUnits) {
        if (!(u.combinedClassId && u.sectionIds.length > 1)) continue;
        const sig = [...u.sectionIds].sort().join('+');
        const g = combGroups.get(sig) ?? { secSet: new Set(u.sectionIds), comb2p: 0, unitKeys: new Set<string>() };
        const c2 = (selected.durationsByUnit.get(u.unitKey) ?? []).filter((d) => d === 2).length;
        g.comb2p += c2;
        g.unitKeys.add(u.unitKey);
        combGroups.set(sig, g);
      }
      for (const g of combGroups.values()) {
        const staffNonCombNonLab2p = new Map<string, { c2: number; unitKeys: Set<string> }>();
        const staffNonCombTotal2p = new Map<string, { c2: number; unitKeys: Set<string> }>();
        let parallelEligibleLab2p = 0;
        for (const u of pendingUnits) {
          if (u.combinedClassId && u.sectionIds.length > 1) continue;
          if (!u.sectionIds.some((s) => g.secSet.has(s))) continue;
          const c2 = (selected.durationsByUnit.get(u.unitKey) ?? []).filter((d) => d === 2).length;
          if (c2 === 0) continue;
          const isLab = u.cmr.meetingType === 'LAB';
          if (u.cmr.courseCode.trim().toUpperCase() === 'CST-1154' && isLab) {
            parallelEligibleLab2p += c2;
          }
          for (const st of u.staffIds) {
            const curTot = staffNonCombTotal2p.get(st) ?? { c2: 0, unitKeys: new Set<string>() };
            curTot.c2 += c2;
            curTot.unitKeys.add(u.unitKey);
            staffNonCombTotal2p.set(st, curTot);
            if (!isLab) {
              const curNl = staffNonCombNonLab2p.get(st) ?? { c2: 0, unitKeys: new Set<string>() };
              curNl.c2 += c2;
              curNl.unitKeys.add(u.unitKey);
              staffNonCombNonLab2p.set(st, curNl);
            }
          }
        }
        // Soft headroom for distinct parallel-eligible LAB placement:
        const combPeriods = pendingUnits
          .filter((u) => g.unitKeys.has(u.unitKey))
          .reduce((acc, u) => acc + u.cmr.totalWeeklyPeriods, 0);
        const desiredDistinctLabBlocks =
          parallelEligibleLab2p > 0
            ? Math.min(parallelEligibleLab2p, Math.max(0, Math.floor((V2_WEEKLY_CAPACITY - combPeriods) / 2)))
            : 0;

        if (desiredDistinctLabBlocks > 0 && g.comb2p + desiredDistinctLabBlocks > MAX_NON_LAB_2P_PER_WEEK) {
          overCombUnits = new Set(g.unitKeys);
          break;
        }
        for (const entry of staffNonCombNonLab2p.values()) {
          if (g.comb2p + entry.c2 > MAX_NON_LAB_2P_PER_WEEK) {
            overCombUnits = new Set([...g.unitKeys, ...entry.unitKeys]);
            break;
          }
        }
        if (overCombUnits) break;
        for (const entry of staffNonCombTotal2p.values()) {
          if (g.comb2p + entry.c2 > MAX_TOTAL_2P_PER_WEEK) {
            overCombUnits = new Set([...g.unitKeys, ...entry.unitKeys]);
            break;
          }
        }
        if (overCombUnits) break;
      }
    }

    if (!overSec && !overStaff && !overCombUnits) break;

    const splittable = pendingUnits.filter((u) => {
      if (!flexByKey.get(u.unitKey)) return false;
      if (u.cmr.meetingType === 'LAB') return false;
      const durs = selected.durationsByUnit.get(u.unitKey) ?? [];
      if (!durs.includes(2) || durs.length >= 5) return false;
      if (overSec) return u.sectionIds.includes(overSec);
      if (overStaff) return u.staffIds.includes(overStaff);
      return overCombUnits ? overCombUnits.has(u.unitKey) : false;
    });
    if (splittable.length === 0) break;
    // Prefer splitting units with the fewest sessions first (e.g. 2+2 -> 2+1+1 before 2+1+1 -> 1+1+1+1)
    splittable.sort((a, b) => {
      const la = (selected.durationsByUnit.get(a.unitKey) ?? []).length;
      const lb = (selected.durationsByUnit.get(b.unitKey) ?? []).length;
      return la - lb || a.unitKey.localeCompare(b.unitKey);
    });
    const minLen = (selected.durationsByUnit.get(splittable[0].unitKey) ?? []).length;
    const tier = splittable.filter((u) => (selected.durationsByUnit.get(u.unitKey) ?? []).length === minLen);
    const chosen = tier[Math.floor(capRng() * tier.length)];
    const cur = [...(selected.durationsByUnit.get(chosen.unitKey) ?? [])];
    const idx2 = cur.indexOf(2);
    cur.splice(idx2, 1, 1, 1);
    cur.sort((a, b) => b - a);
    selected.durationsByUnit.set(chosen.unitKey, cur);
    adjusted = true;
  }

  // Recompute summary counts after half-day feasibility capping
  let totalSessionsCount = 0;
  let twoPeriodSessionsCount = 0;
  let onePeriodSessionsCount = 0;
  for (const u of pendingUnits) {
    const durs = selected.durationsByUnit.get(u.unitKey) ?? [];
    for (const d of durs) {
      totalSessionsCount++;
      if (d === 2) twoPeriodSessionsCount++;
      else onePeriodSessionsCount++;
    }
  }
  selected.totalSessions = totalSessionsCount;
  selected.twoPeriodSessions = twoPeriodSessionsCount;
  selected.onePeriodSessions = onePeriodSessionsCount;
  selected.twoPeriodRatio =
    totalSessionsCount > 0 ? Number((twoPeriodSessionsCount / totalSessionsCount).toFixed(4)) : 0;

  const unitDistributions: Record<string, string> = {};

  for (const u of pendingUnits) {
    const durs = selected.durationsByUnit.get(u.unitKey) ?? [];
    const pattern = formatDurationsPattern(durs);
    unitDistributions[`${u.cmr.courseCode} (${u.sectionNames.join('+')}) ${u.cmr.meetingType}`] = pattern;

    const isCombined = Boolean(u.combinedClassId && u.sectionIds.length > 1);
    const priorityBucket = isCombined
      ? 0
      : u.cmr.meetingType === 'PRACTICAL' || u.cmr.meetingType === 'LISTENING'
        ? 1
        : u.cmr.meetingType === 'LAB'
          ? 2
          : 3;

    let ordinal = 0;
    for (const d of durs) {
      ordinal++;
      const pps: 1 | 2 = d >= 2 ? 2 : 1;
      tasks.push({
        unitKey: u.unitKey,
        courseId: u.cmr.courseId,
        courseCode: u.cmr.courseCode,
        courseName: u.cmr.courseName ?? u.cmr.courseCode,
        semesterId: u.cmr.semesterId,
        semesterNo: u.cmr.semesterNo,
        sectionIds: u.sectionIds,
        sectionNames: u.sectionNames,
        combinedClassId: u.combinedClassId,
        combinedSectionsLabel: isCombined ? u.sectionNames.join('+') : null,
        electiveBlockId: u.electiveBlockId ?? null,
        electiveBlockName: u.electiveBlockName ?? null,
        electiveAlternatives: u.electiveAlternatives,
        roomSlotsRequired: u.roomSlotsRequired,
        staffIds: u.staffIds,
        staffNames: u.staffNames,
        meetingType: u.cmr.meetingType,
        weeklySessionFrequency: durs.length,
        totalWeeklyPeriods: u.cmr.totalWeeklyPeriods,
        periodsPerSession: pps,
        selectedDistribution: pattern,
        sessionOrdinal: ordinal,
        priorityBucket,
      });
    }
  }

  return {
    tasks,
    issues,
    distributionSummary: {
      totalSessions: selected.totalSessions,
      twoPeriodSessions: selected.twoPeriodSessions,
      onePeriodSessions: selected.onePeriodSessions,
      twoPeriodRatio: selected.twoPeriodRatio,
      flexibleLectureSessions: selected.flexibleLectureSessions,
      flexibleLectureTwoPeriodSessions: selected.flexibleLectureTwoPeriodSessions,
      flexibleLectureOnePeriodSessions: selected.flexibleLectureOnePeriodSessions,
      flexibleLectureTwoPeriodRatio: selected.flexibleLectureTwoPeriodRatio,
      mandatoryLabSessions: selected.mandatoryLabSessions,
      mandatoryLabTwoPeriodSessions: selected.mandatoryLabTwoPeriodSessions,
      mandatoryLabTwoPeriodRatio: selected.mandatoryLabTwoPeriodRatio,
      softTargetStatus: selected.softTargetStatus,
      unitDistributions,
    },
  };
}

const V2_HARD_CONSTRAINTS_CHECKED = [
  'WEEKLY_CAPACITY_30_PERIODS',
  'NO_SECTION_OVERLAP',
  'NO_LECTURER_OVERLAP',
  'SAME_COURSE_SAME_SEMESTER_SAME_PERIOD',
  'NO_LUNCH_BREAK_CROSSING',
  'MAX_ONE_SESSION_PER_UNIT_PER_DAY',
  'ROOM_TYPE_CONCURRENCY_CAPACITY',
  'LAB_TWO_CONSECUTIVE_PERIODS',
];

const V2_WEEKLY_CAPACITY = V2_TEACHING_DAYS.length * 6; // 5 days × 6 periods = 30

interface InfeasibilityProofResult {
  proven: boolean;
  reasonCode: string;
  message: string;
  proofSummary: string;
  unplacedRequirements: V2SolverDiagnostics['unplacedRequirements'];
  issues: V2ValidationIssue[];
}

/**
 * Exact, mathematically sound infeasibility pre-check under V2 hard constraints.
 * Only reports PROVEN_INFEASIBLE when a rigorous capacity or pigeonhole contradiction
 * holds under the exact hard timetable rules.
 */
function proveV2Infeasibility(
  tasks: readonly SessionTask[],
  rooms: readonly V2RoomRef[],
): InfeasibilityProofResult | null {
  const activeRooms = rooms.filter((r) => r.isActive);
  const theatreCap = activeRooms.filter((r) => r.roomType === 'THEATRE').length;
  const labCap = activeRooms.filter((r) => r.roomType === 'LAB').length;
  const practicalCap = activeRooms.filter((r) => r.roomType === 'PRACTICAL_LAB').length;
  const languageCap = activeRooms.filter((r) => r.roomType === 'LANGUAGE_LAB').length;

  // 1. Unit session count > 5 teaching days (max 1 session/unit/day)
  const unitSessionCount = new Map<string, { count: number; task: SessionTask }>();
  for (const t of tasks) {
    const cur = unitSessionCount.get(t.unitKey);
    if (cur) cur.count++;
    else unitSessionCount.set(t.unitKey, { count: 1, task: t });
  }
  for (const { count, task } of unitSessionCount.values()) {
    if (count > V2_TEACHING_DAYS.length) {
      const msg = `${task.courseCode} (${task.meetingType}, Sec ${task.sectionNames.join('+')}) requires ${count} sessions/week, exceeding ${V2_TEACHING_DAYS.length} teaching days`;
      return {
        proven: true,
        reasonCode: 'PROVEN_INFEASIBLE_UNIT_DAYS',
        message: msg,
        proofSummary: msg,
        unplacedRequirements: [
          {
            courseCode: task.courseCode,
            meetingType: task.meetingType,
            sectionNames: task.sectionNames,
            detail: `${count} sessions/week > 5 teaching days`,
          },
        ],
        issues: [{ code: 'PROVEN_INFEASIBLE', category: 'CONSTRAINT', message: msg, courseCode: task.courseCode }],
      };
    }
  }

  // 2. Single-section weekly capacity > 30
  const secPeriods = new Map<string, { periods: number; name: string }>();
  for (const t of tasks) {
    for (let i = 0; i < t.sectionIds.length; i++) {
      const sid = t.sectionIds[i];
      const sname = t.sectionNames[i] ?? sid;
      const cur = secPeriods.get(sid) ?? { periods: 0, name: sname };
      cur.periods += t.periodsPerSession;
      secPeriods.set(sid, cur);
    }
  }
  for (const { periods, name } of secPeriods.values()) {
    if (periods > V2_WEEKLY_CAPACITY) {
      const msg = `Section ${name} requires ${periods} periods/week, exceeding weekly capacity (${V2_WEEKLY_CAPACITY})`;
      return {
        proven: true,
        reasonCode: 'PROVEN_INFEASIBLE_SECTION_CAPACITY',
        message: msg,
        proofSummary: msg,
        unplacedRequirements: [
          { courseCode: `SEC-${name}`, meetingType: 'LECTURE', sectionNames: [name], detail: `${periods}p > ${V2_WEEKLY_CAPACITY}p` },
        ],
        issues: [{ code: 'PROVEN_INFEASIBLE', category: 'CONSTRAINT', message: msg }],
      };
    }
  }

  // 3. Single-lecturer weekly capacity > 30
  const staffPeriods = new Map<string, { periods: number; name: string }>();
  for (const t of tasks) {
    for (let i = 0; i < t.staffIds.length; i++) {
      const stId = t.staffIds[i];
      const stName = t.staffNames[i] ?? stId;
      const cur = staffPeriods.get(stId) ?? { periods: 0, name: stName };
      cur.periods += t.periodsPerSession;
      staffPeriods.set(stId, cur);
    }
  }
  for (const { periods, name } of staffPeriods.values()) {
    if (periods > V2_WEEKLY_CAPACITY) {
      const msg = `Lecturer ${name} is assigned ${periods} periods/week, exceeding weekly capacity (${V2_WEEKLY_CAPACITY})`;
      return {
        proven: true,
        reasonCode: 'PROVEN_INFEASIBLE_LECTURER_CAPACITY',
        message: msg,
        proofSummary: msg,
        unplacedRequirements: [
          { courseCode: name, meetingType: 'LECTURE', sectionNames: [], detail: `${periods}p > ${V2_WEEKLY_CAPACITY}p` },
        ],
        issues: [{ code: 'PROVEN_INFEASIBLE', category: 'TEACHING_ASSIGNMENT', message: msg }],
      };
    }
  }

  // 4. Room-type weekly capacity check
  const checkRoomCap = (label: string, required: number, roomCount: number, mt: V2MeetingType): InfeasibilityProofResult | null => {
    const cap = roomCount * V2_WEEKLY_CAPACITY;
    if (required > cap) {
      const msg = `${label} requires ${required} room-periods/week, exceeding total capacity (${roomCount} active room(s) × ${V2_WEEKLY_CAPACITY} = ${cap})`;
      return {
        proven: true,
        reasonCode: 'PROVEN_INFEASIBLE_ROOM_CAPACITY',
        message: msg,
        proofSummary: msg,
        unplacedRequirements: [{ courseCode: label, meetingType: mt, sectionNames: [], detail: `${required}p > ${cap}p` }],
        issues: [{ code: 'PROVEN_INFEASIBLE', category: 'ROOM', message: msg }],
      };
    }
    return null;
  };
  const theatreReq = tasks.filter((t) => t.combinedClassId && t.sectionIds.length > 1).reduce((s, t) => s + t.periodsPerSession * t.roomSlotsRequired, 0);
  const labReq = tasks.filter((t) => !t.combinedClassId && t.meetingType === 'LAB').reduce((s, t) => s + t.periodsPerSession * t.roomSlotsRequired, 0);
  const pracReq = tasks.filter((t) => !t.combinedClassId && t.meetingType === 'PRACTICAL').reduce((s, t) => s + t.periodsPerSession * t.roomSlotsRequired, 0);
  const listReq = tasks.filter((t) => !t.combinedClassId && t.meetingType === 'LISTENING').reduce((s, t) => s + t.periodsPerSession * t.roomSlotsRequired, 0);

  const roomProof =
    checkRoomCap('THEATRE (Combined LECTURE)', theatreReq, theatreCap, 'LECTURE') ??
    checkRoomCap('LAB', labReq, labCap, 'LAB') ??
    checkRoomCap('PRACTICAL_LAB', pracReq, practicalCap, 'PRACTICAL') ??
    checkRoomCap('LANGUAGE_LAB', listReq, languageCap, 'LISTENING');
  if (roomProof) return roomProof;

  // 5. Exact Pigeonhole Proof: Combined Lecture block C + pairwise-disjoint same-course non-combined tasks D
  //    Under V2 hard constraints:
  //    - Every Combined Lecture covering section set S occupies ALL sections in S simultaneously (|C| disjoint periods).
  //    - Every non-combined task of a single course K touching any section in S cannot overlap C (section clash)
  //      AND cannot overlap any other task of course K (hard Same-Course-Same-Semester-Same-Period rule).
  //    - Therefore |C| + |D_K| <= 30 is a mathematically necessary condition.
  const combinedTasks = tasks.filter((t) => t.combinedClassId && t.sectionIds.length > 1);
  if (combinedTasks.length > 0) {
    // Group combined tasks by exact section-set signature
    const combBySecSet = new Map<string, { sectionIds: Set<string>; sectionNames: string[]; periods: number; courses: Set<string> }>();
    for (const ct of combinedTasks) {
      const sig = [...ct.sectionIds].sort().join('+');
      const cur = combBySecSet.get(sig) ?? {
        sectionIds: new Set(ct.sectionIds),
        sectionNames: [...ct.sectionNames],
        periods: 0,
        courses: new Set<string>(),
      };
      cur.periods += ct.periodsPerSession;
      cur.courses.add(ct.courseCode);
      combBySecSet.set(sig, cur);
    }

    const nonCombinedByCourse = new Map<string, SessionTask[]>();
    for (const t of tasks) {
      if (t.combinedClassId && t.sectionIds.length > 1) continue;
      const list = nonCombinedByCourse.get(t.courseId) ?? [];
      list.push(t);
      nonCombinedByCourse.set(t.courseId, list);
    }

    for (const group of combBySecSet.values()) {
      for (const courseTasks of nonCombinedByCourse.values()) {
        const overlapping = courseTasks.filter((t) => t.sectionIds.some((sid) => group.sectionIds.has(sid)));
        if (overlapping.length === 0) continue;
        const sample = overlapping[0];
        const isParallelDistinctLecturerLab =
          sample.courseCode.trim().toUpperCase() === 'CST-1154' && sample.meetingType === 'LAB';

        // Under the authoritative CST-1154 parallel-distinct-lecturer LAB rule, sections with DIFFERENT
        // lecturers CAN overlap in distinct LAB rooms, whereas sections sharing the SAME lecturer (e.g. B & C)
        // MUST be pairwise disjoint. Thus the mathematically sound disjoint lower bound is:
        //   max(max_single_lecturer_periods, ceil(total_lab_periods / labCap))
        // For all other courses, Same-Course-Same-Semester-Same-Period applies to the full course sum.
        let disjointCoursePeriods: number;
        let boundReason: string;
        if (isParallelDistinctLecturerLab) {
          const perStaff = new Map<string, { periods: number; name: string }>();
          for (const t of overlapping) {
            for (let i = 0; i < t.staffIds.length; i++) {
              const sid = t.staffIds[i];
              const cur = perStaff.get(sid) ?? { periods: 0, name: t.staffNames[i] ?? sid };
              cur.periods += t.periodsPerSession;
              perStaff.set(sid, cur);
            }
          }
          let maxStaffPeriods = 0;
          let bottleneckStaff = '';
          for (const entry of perStaff.values()) {
            if (entry.periods > maxStaffPeriods) {
              maxStaffPeriods = entry.periods;
              bottleneckStaff = entry.name;
            }
          }
          const totalLabPeriods = overlapping.reduce((s, t) => s + t.periodsPerSession, 0);
          const roomBound = labCap > 0 ? Math.ceil(totalLabPeriods / labCap) : totalLabPeriods;
          disjointCoursePeriods = Math.max(maxStaffPeriods, roomBound);
          boundReason =
            maxStaffPeriods >= roomBound
              ? `shared lecturer assignment (${bottleneckStaff})`
              : `LAB room concurrency (${labCap} active LAB room(s))`;
        } else {
          disjointCoursePeriods = overlapping.reduce((s, t) => s + t.periodsPerSession, 0);
          boundReason =
            `the Same-Course-Same-Semester-Same-Period rule` +
            (sample.staffNames.length > 0 ? ` and shared lecturer assignment (${sample.staffNames.join(', ')})` : '');
        }

        const totalDistinctNeeded = group.periods + disjointCoursePeriods;
        if (totalDistinctNeeded > V2_WEEKLY_CAPACITY) {
          const secList = [...new Set(overlapping.flatMap((t) => t.sectionNames))].sort();
          const proofSummary =
            `Proven pigeonhole contradiction (${totalDistinctNeeded} > ${V2_WEEKLY_CAPACITY}): ` +
            `Combined Lectures blocking [${group.sectionNames.join(', ')}] (${[...group.courses].join(', ')}) require ${group.periods} distinct periods, ` +
            `leaving ${V2_WEEKLY_CAPACITY - group.periods} free slots, while non-combined ${sample.courseCode} (${sample.meetingType}, Sec ${secList.join(', ')}) ` +
            `requires ${disjointCoursePeriods} pairwise-disjoint periods under ${boundReason}.`;
          return {
            proven: true,
            reasonCode: 'PROVEN_INFEASIBLE_PIGEONHOLE',
            message: proofSummary,
            proofSummary,
            unplacedRequirements: [
              {
                courseCode: sample.courseCode,
                meetingType: sample.meetingType,
                sectionNames: secList,
                detail: `${group.periods}p Combined + ${disjointCoursePeriods}p ${sample.courseCode} = ${totalDistinctNeeded}p > ${V2_WEEKLY_CAPACITY}p`,
              },
            ],
            issues: [
              {
                code: 'PROVEN_INFEASIBLE_PIGEONHOLE',
                category: 'CONSTRAINT',
                message: proofSummary,
                courseCode: sample.courseCode,
                semesterNo: sample.semesterNo,
              },
            ],
          };
        }
      }
    }
  }

  return null;
}

function solveSingleAttempt(
  generationId: string,
  tasks: readonly SessionTask[],
  rooms: readonly V2RoomRef[],
  seed: number,
  maxNodes: number,
  externalSessions: readonly V2ScheduledSession[] = [],
):
  | {
      ok: true;
      unallocated: V2UnallocatedSession[];
      nodesExplored: number;
      backtracks: number;
      forwardCheckPrunes: number;
    }
  | {
      ok: false;
      budgetExhausted: boolean;
      nodesExplored: number;
      backtracks: number;
      forwardCheckPrunes: number;
      deepestUnplacedTask: SessionTask | null;
      reason: string;
    } {
  const rng = createSeededRng(seed);

  const activeRooms = rooms.filter((r) => r.isActive);
  const theatreCap = activeRooms.filter((r) => r.roomType === 'THEATRE').length;
  const labCap = activeRooms.filter((r) => r.roomType === 'LAB').length;
  const practicalCap = activeRooms.filter((r) => r.roomType === 'PRACTICAL_LAB').length;
  const languageCap = activeRooms.filter((r) => r.roomType === 'LANGUAGE_LAB').length;

  // Deterministic canonical base array (MRV selects dynamically at every step; tie-break uses degree + stable keys)
  const taskList = [...tasks].sort(
    (a, b) =>
      a.priorityBucket - b.priorityBucket ||
      b.periodsPerSession - a.periodsPerSession ||
      b.sectionIds.length - a.sectionIds.length ||
      a.unitKey.localeCompare(b.unitKey) ||
      a.sessionOrdinal - b.sessionOrdinal,
  );
  const n = taskList.length;

  // Precompute static constraint neighbor graph & degree for MRV tie-breaking and fast Forward Checking
  const neighbors: number[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    const a = taskList[i];
    const aSec = new Set(a.sectionIds);
    const aSt = new Set(a.staffIds);
    const aComb = Boolean(a.combinedClassId && a.sectionIds.length > 1);
    for (let j = i + 1; j < n; j++) {
      const b = taskList[j];
      const bComb = Boolean(b.combinedClassId && b.sectionIds.length > 1);
      const sharesUnit = a.unitKey === b.unitKey;
      const sharesCourse = a.courseId === b.courseId && a.semesterId === b.semesterId;
      const sharesSec = b.sectionIds.some((s) => aSec.has(s));
      const sharesStaff = b.staffIds.some((s) => aSt.has(s));
      const sharesConstrainedPool =
        (aComb && bComb) ||
        (!aComb && !bComb && a.meetingType === b.meetingType && a.meetingType !== 'LECTURE');
      if (sharesUnit || sharesCourse || sharesSec || sharesStaff || sharesConstrainedPool) {
        neighbors[i].push(j);
        neighbors[j].push(i);
      }
    }
  }
  const degree = neighbors.map((list) => list.length);

  // Pre-build integer-indexed bitmask lookup tables (30-bit weekly slot mask: bit = (day-1)*6 + (period-1))
  // Eliminates ALL string allocations inside MRV + Forward Checking inner loops (~500x faster, 100% identical constraints!)
  const secIdToIdx = new Map<string, number>();
  const staffIdToIdx = new Map<string, number>();
  const courseIdToIdx = new Map<string, number>();
  const unitKeyToIdx = new Map<string, number>();

  const getIdx = (map: Map<string, number>, key: string): number => {
    let idx = map.get(key);
    if (idx === undefined) {
      idx = map.size;
      map.set(key, idx);
    }
    return idx;
  };

  interface CompiledTask {
    task: SessionTask;
    unitIdx: number;
    courseIdx: number;
    isParallelEligibleLab: boolean;
    secIndices: number[];
    staffIndices: number[];
    isCombined: boolean;
    roomPool: 0 | 1 | 2 | 3 | 4; // 0=CLASS, 1=THEATRE, 2=LAB, 3=PRACTICAL, 4=LISTENING
    roomCap: number;
    roomNeed: number;
    /** Exact symmetry-breaking links for identical-duration sessions of the same unit (day(prev) < day(this) < day(next)) */
    prevSymIdx: number;
    nextSymIdx: number;
    candidates: Array<{
      day: number;
      dayBit: number;
      start: number;
      end: number;
      slotMask: number;
      /** For 1p tasks, the paired 2p block mask (e.g. P1-P2) so LCV prefers pairing with an already-half-used 2p slot */
      pairBlockMask: number;
      slots: number[];
    }>;
  }

  // Exact 10 half-day masks: each 3-period half-day (P1-P2-P3 or P4-P5-P6) holds AT MOST ONE 2p session
  // (either [P1,P2] or [P2,P3] in morning; [P4,P5] or [P5,P6] in afternoon). Never crosses lunch P3-P4.
  const HALF_DAY_2P_OPT_A = new Int32Array(10);
  const HALF_DAY_2P_OPT_B = new Int32Array(10);
  for (let d = 0; d < 5; d++) {
    // Morning half-day (P1-P2 or P2-P3)
    HALF_DAY_2P_OPT_A[d * 2 + 0] = 0b011 << (d * 6 + 0);
    HALF_DAY_2P_OPT_B[d * 2 + 0] = 0b110 << (d * 6 + 0);
    // Afternoon half-day (P4-P5 or P5-P6)
    HALF_DAY_2P_OPT_A[d * 2 + 1] = 0b011 << (d * 6 + 3);
    HALF_DAY_2P_OPT_B[d * 2 + 1] = 0b110 << (d * 6 + 3);
  }

  const compiled: CompiledTask[] = taskList.map((t) => {
    const isCombined = Boolean(t.combinedClassId && t.sectionIds.length > 1);
    const roomPool: 0 | 1 | 2 | 3 | 4 = isCombined
      ? 1
      : t.meetingType === 'LAB'
        ? 2
        : t.meetingType === 'PRACTICAL'
          ? 3
          : t.meetingType === 'LISTENING'
            ? 4
            : 0;
    const roomCap =
      roomPool === 1
        ? theatreCap
        : roomPool === 2
          ? labCap
          : roomPool === 3
            ? practicalCap
            : roomPool === 4
              ? languageCap
              : 999;

    const pairs: CompiledTask['candidates'] = [];
    const validStarts = getValidStartPeriods(t.meetingType, t.periodsPerSession);
    for (const day of V2_TEACHING_DAYS) {
      const dayBit = 1 << (day - 1);
      for (const start of validStarts) {
        const end = start + t.periodsPerSession - 1;
        let slotMask = 0;
        const slots: number[] = [];
        for (let p = start; p <= end; p++) {
          const sIdx = (day - 1) * 6 + (p - 1);
          slotMask |= 1 << sIdx;
          slots.push(sIdx);
        }
        const pairStart = start % 2 === 1 ? start : start - 1;
        const pairBlockMask = 0b11 << ((day - 1) * 6 + (pairStart - 1));
        pairs.push({ day, dayBit, start, end, slotMask, pairBlockMask, slots });
      }
    }
    const isCst1154ParallelLab =
      t.courseCode.trim().toUpperCase() === 'CST-1154' && t.meetingType === 'LAB';
    return {
      task: t,
      unitIdx: getIdx(unitKeyToIdx, t.unitKey),
      // CST-1154 LAB allows parallel sessions across distinct lecturers/sections (enforced via secMask, staffMask & LAB pool)
      courseIdx: isCst1154ParallelLab ? -1 : getIdx(courseIdToIdx, `${t.courseId}|${t.semesterId}`),
      isParallelEligibleLab: isCst1154ParallelLab,
      secIndices: t.sectionIds.map((id) => getIdx(secIdToIdx, `${t.semesterId}|${id}`)),
      staffIndices: t.staffIds.map((id) => getIdx(staffIdToIdx, id)),
      isCombined,
      roomPool,
      roomCap,
      roomNeed: t.roomSlotsRequired,
      prevSymIdx: -1,
      nextSymIdx: -1,
      candidates: seededShuffle(pairs, rng),
    };
  });

  // Link symmetric tasks (identical unitIdx + identical periodsPerSession) in canonical chain:
  // Since unitDayMask forbids same-day placement for a unit, day(s1) < day(s2) < ... eliminates k! duplicate trees with ZERO solution loss.
  const symGroups = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const key = `${compiled[i].unitIdx}|${compiled[i].task.periodsPerSession}`;
    const arr = symGroups.get(key) ?? [];
    arr.push(i);
    symGroups.set(key, arr);
  }
  for (const arr of symGroups.values()) {
    for (let k = 0; k < arr.length; k++) {
      if (k > 0) compiled[arr[k]].prevSymIdx = arr[k - 1];
      if (k + 1 < arr.length) compiled[arr[k]].nextSymIdx = arr[k + 1];
    }
  }

  // Compact O(1) bitmask & count occupancy arrays (zero GC pressure!)
  const secMask = new Int32Array(secIdToIdx.size);
  const staffMask = new Int32Array(staffIdToIdx.size);
  const courseMask = new Int32Array(courseIdToIdx.size);
  const unitDayMask = new Int32Array(unitKeyToIdx.size);
  const assignedDay = new Int8Array(n); // 0 = unassigned, 1..5 = assigned day
  // Remaining unassigned 2p tasks per section (separated by non-LAB vs LAB for sound O(1) forward checking:
  // non-LAB 2p sessions strictly require morning/afternoon half-days; LAB 2p sessions may also occupy P3-P4).
  const remNonLab2pForSec = new Int16Array(secIdToIdx.size);
  const remLab2pForSec = new Int16Array(secIdToIdx.size);
  for (let i = 0; i < n; i++) {
    if (compiled[i].task.periodsPerSession === 2) {
      const isLab = compiled[i].task.meetingType === 'LAB';
      for (const s of compiled[i].secIndices) {
        if (isLab) remLab2pForSec[s]++;
        else remNonLab2pForSec[s]++;
      }
    }
  }
  // Room pool occupancy per 30 weekly slots (pools 1..4)
  const poolOcc = [
    new Int16Array(30),
    new Int16Array(30),
    new Int16Array(30),
    new Int16Array(30),
    new Int16Array(30),
  ];
  // Soft occupancy counter per weekly slot for parallel-eligible CST-1154 LAB tasks (minimizes unnecessary parallel overlap)
  const parallelLabSlotCount = new Int16Array(30);

  // Phase 2.6: Pre-seed global lecturer & physical room-pool occupancy from OTHER semesters (externalSessions)
  const currentSemId = taskList[0]?.semesterId ?? '';
  for (const ext of externalSessions) {
    if (ext.semesterId === currentSemId) continue;
    const extPool =
      ext.roomId
        ? ext.roomType === 'THEATRE'
          ? 1
          : ext.roomType === 'LAB'
            ? 2
            : ext.roomType === 'PRACTICAL_LAB'
              ? 3
              : ext.roomType === 'LANGUAGE_LAB'
                ? 4
                : 0
        : 0;
    for (let p = ext.startPeriodNo; p <= ext.endPeriodNo; p++) {
      const sIdx = (ext.dayOfWeek - 1) * 6 + (p - 1);
      if (sIdx < 0 || sIdx >= 30) continue;
      const bit = 1 << sIdx;
      for (const stId of ext.staffIds) {
        const stIdx = staffIdToIdx.get(stId);
        if (stIdx !== undefined) staffMask[stIdx] |= bit;
      }
      if (extPool !== 0) {
        poolOcc[extPool][sIdx] += 1;
      }
    }
  }

  const assigned = new Uint8Array(n);
  const placements: Array<{ task: SessionTask; day: number; start: number; end: number }> = [];
  let nodes = 0;
  let backtracks = 0;
  let forwardCheckPrunes = 0;
  let deepestCount = -1;
  let deepestUnplacedTask: SessionTask | null = null;

  const canPlaceCompiled = (
    ct: CompiledTask,
    cand: CompiledTask['candidates'][number],
  ): boolean => {
    if (unitDayMask[ct.unitIdx] & cand.dayBit) return false;
    if (ct.prevSymIdx !== -1 && assignedDay[ct.prevSymIdx] !== 0 && cand.day <= assignedDay[ct.prevSymIdx]) {
      return false;
    }
    if (ct.nextSymIdx !== -1 && assignedDay[ct.nextSymIdx] !== 0 && cand.day >= assignedDay[ct.nextSymIdx]) {
      return false;
    }
    if (ct.courseIdx !== -1 && (courseMask[ct.courseIdx] & cand.slotMask)) return false;
    for (let i = 0; i < ct.secIndices.length; i++) {
      if (secMask[ct.secIndices[i]] & cand.slotMask) return false;
    }
    for (let i = 0; i < ct.staffIndices.length; i++) {
      if (staffMask[ct.staffIndices[i]] & cand.slotMask) return false;
    }
    if (ct.roomPool !== 0) {
      const occ = poolOcc[ct.roomPool];
      for (let i = 0; i < cand.slots.length; i++) {
        if (occ[cand.slots[i]] + ct.roomNeed > ct.roomCap) return false;
      }
    }
    return true;
  };

  const applyCompiled = (
    idx: number,
    ct: CompiledTask,
    cand: CompiledTask['candidates'][number],
    delta: 1 | -1,
  ) => {
    if (delta === 1) {
      assignedDay[idx] = cand.day;
      unitDayMask[ct.unitIdx] |= cand.dayBit;
      if (ct.courseIdx !== -1) courseMask[ct.courseIdx] |= cand.slotMask;
      const isLab2p = ct.task.periodsPerSession === 2 && ct.task.meetingType === 'LAB';
      const isNonLab2p = ct.task.periodsPerSession === 2 && ct.task.meetingType !== 'LAB';
      for (let i = 0; i < ct.secIndices.length; i++) {
        secMask[ct.secIndices[i]] |= cand.slotMask;
        if (isLab2p) remLab2pForSec[ct.secIndices[i]]--;
        else if (isNonLab2p) remNonLab2pForSec[ct.secIndices[i]]--;
      }
      for (let i = 0; i < ct.staffIndices.length; i++) staffMask[ct.staffIndices[i]] |= cand.slotMask;
    } else {
      assignedDay[idx] = 0;
      unitDayMask[ct.unitIdx] &= ~cand.dayBit;
      if (ct.courseIdx !== -1) courseMask[ct.courseIdx] &= ~cand.slotMask;
      const isLab2p = ct.task.periodsPerSession === 2 && ct.task.meetingType === 'LAB';
      const isNonLab2p = ct.task.periodsPerSession === 2 && ct.task.meetingType !== 'LAB';
      for (let i = 0; i < ct.secIndices.length; i++) {
        secMask[ct.secIndices[i]] &= ~cand.slotMask;
        if (isLab2p) remLab2pForSec[ct.secIndices[i]]++;
        else if (isNonLab2p) remNonLab2pForSec[ct.secIndices[i]]++;
      }
      for (let i = 0; i < ct.staffIndices.length; i++) staffMask[ct.staffIndices[i]] &= ~cand.slotMask;
    }
    if (ct.roomPool !== 0) {
      const occ = poolOcc[ct.roomPool];
      const d = delta * ct.roomNeed;
      for (let i = 0; i < cand.slots.length; i++) occ[cand.slots[i]] += d;
    }
    if (ct.isParallelEligibleLab) {
      for (let i = 0; i < cand.slots.length; i++) parallelLabSlotCount[cand.slots[i]] += delta;
    }
  };

  const hasEnough2pCapacity = (secIndices: number[]): boolean => {
    for (let i = 0; i < secIndices.length; i++) {
      const s = secIndices[i];
      const needNonLab = remNonLab2pForSec[s];
      const needLab = remLab2pForSec[s];
      const needTotal = needNonLab + needLab;
      if (needTotal <= 0) continue;
      const m = secMask[s];

      // 1. Non-LAB 2p tasks strictly require non-lunch half-days (P1-P2/P2-P3 or P4-P5/P5-P6)
      if (needNonLab > 0) {
        let freeHalfDays = 0;
        for (let h = 0; h < 10; h++) {
          if ((m & HALF_DAY_2P_OPT_A[h]) === 0 || (m & HALF_DAY_2P_OPT_B[h]) === 0) {
            freeHalfDays++;
            if (freeHalfDays >= needNonLab) break;
          }
        }
        if (freeHalfDays < needNonLab) return false;
      }

      // 2. Total 2p tasks (non-LAB + LAB, where LAB may use P3-P4): max disjoint adjacent pairs across 5 days
      let maxDisjointPairs = 0;
      for (let d = 0; d < 5; d++) {
        const dm = (m >> (d * 6)) & 0b111111;
        let p = 0;
        while (p < 5) {
          if ((dm & (0b11 << p)) === 0) {
            maxDisjointPairs++;
            p += 2;
          } else {
            p += 1;
          }
        }
        if (maxDisjointPairs >= needTotal) break;
      }
      if (maxDisjointPairs < needTotal) return false;
    }
    return true;
  };

  const countLegalCandidates = (idx: number): number => {
    const ct = compiled[idx];
    let count = 0;
    for (let i = 0; i < ct.candidates.length; i++) {
      if (canPlaceCompiled(ct, ct.candidates[i])) count++;
    }
    return count;
  };

  const hasAnyLegalCandidate = (idx: number): boolean => {
    const ct = compiled[idx];
    for (let i = 0; i < ct.candidates.length; i++) {
      if (canPlaceCompiled(ct, ct.candidates[i])) return true;
    }
    return false;
  };

  /**
   * Phase 2.5 MRV (dom/wdeg) + Forward Checking + Geometric Restarts (30-bit integer bitmasks):
   * - Dynamically selects the unassigned task minimizing (legal / failWeight[i]) (MRV + conflict-weighted degree).
   * - Deterministic tie-break: degree (highest first) -> priorityBucket -> periodsPerSession -> stable index.
   * - Forward Checking: immediately after assigning, checks 2p-slot capacity + every unassigned neighbor
   *   for empty domains and backtracks immediately, incrementing failWeight on the wiping-out variables.
   * - Geometric restarts preserve learned failWeight[] so bottleneck variables rise to the root of the tree,
   *   eliminating chronological-backtracking thrashing on tight semesters (27-29p/30p) while remaining 100% deterministic.
   */
  const failWeight = new Float64Array(n).fill(1);
  let restartLimit = 250;
  let restartNodes = 0;
  let restartedThisRun = false;

  const backtrack = (placedCount: number): boolean => {
    if (placedCount === n) return true;
    nodes++;
    restartNodes++;
    if (nodes > maxNodes) return false;
    if (restartNodes > restartLimit) {
      restartedThisRun = true;
      return false;
    }

    // 1. Dynamic MRV (dom/wdeg) variable selection
    let bestIdx = -1;
    let bestScore = Infinity;
    let bestLegalCount = Infinity;
    for (let i = 0; i < n; i++) {
      if (assigned[i]) continue;
      const legal = countLegalCandidates(i);
      if (legal === 0) {
        failWeight[i] += 1;
        if (placedCount > deepestCount) {
          deepestCount = placedCount;
          deepestUnplacedTask = taskList[i];
        }
        return false;
      }
      const score = legal / failWeight[i];
      if (
        score < bestScore - 1e-9 ||
        (Math.abs(score - bestScore) <= 1e-9 &&
          bestIdx !== -1 &&
          (legal < bestLegalCount ||
            (legal === bestLegalCount &&
              (degree[i] > degree[bestIdx] ||
                (degree[i] === degree[bestIdx] &&
                  (taskList[i].priorityBucket < taskList[bestIdx].priorityBucket ||
                    (taskList[i].priorityBucket === taskList[bestIdx].priorityBucket && i < bestIdx)))))))
      ) {
        bestScore = score;
        bestLegalCount = legal;
        bestIdx = i;
      }
    }
    if (bestIdx === -1) return false;

    const ct = compiled[bestIdx];
    const task = ct.task;
    if (placedCount > deepestCount) {
      deepestCount = placedCount;
      deepestUnplacedTask = task;
    }

    // 2. Fast LCV value ordering:
    //    - For 1p tasks, prefer pairing into an already half-used 2p block to preserve 2p capacity.
    //    - Prefer slots that conflict with the fewest unassigned neighbors (cross-section / staff / pool).
    //    - Ties preserve the deterministic seeded candidate order.
    const legalCands: Array<{ cand: CompiledTask['candidates'][number]; score: number; ord: number }> = [];
    const nbs = neighbors[bestIdx];
    const isOnePeriod = task.periodsPerSession === 1;
    for (let ci = 0; ci < ct.candidates.length; ci++) {
      const cand = ct.candidates[ci];
      if (!canPlaceCompiled(ct, cand)) continue;
      let score = 0;
      // Soft minimum-parallelism objective for parallel-eligible LABs (e.g. CST-1154):
      // Strongly prefer distinct time slots over overlapping another section's LAB, without blocking feasibility.
      if (ct.isParallelEligibleLab) {
        for (let si = 0; si < cand.slots.length; si++) {
          if (parallelLabSlotCount[cand.slots[si]] > 0) score += 200;
        }
      }
      if (isOnePeriod) {
        // Placing a 1p session at P2 or P5 (middle of a 3-period half-day) destroys that half-day's 2p slot!
        const isMiddleOfHalfDay = cand.start === 2 || cand.start === 5;
        if (isMiddleOfHalfDay) {
          for (let si = 0; si < ct.secIndices.length; si++) {
            const sIdx = ct.secIndices[si];
            if (remNonLab2pForSec[sIdx] + remLab2pForSec[sIdx] > 0) score += 50;
          }
        }
      }
      for (let ni = 0; ni < nbs.length; ni++) {
        const nbIdx = nbs[ni];
        if (assigned[nbIdx]) continue;
        const nb = compiled[nbIdx];
        if (nb.unitIdx === ct.unitIdx) continue;
        // If neighbor's sections & staff are currently free at cand.slotMask, blocking cand reduces neighbor's domain
        let nbFreeHere = nb.courseIdx === -1 || (courseMask[nb.courseIdx] & cand.slotMask) === 0;
        if (nbFreeHere) {
          for (let si = 0; si < nb.secIndices.length; si++) {
            if (secMask[nb.secIndices[si]] & cand.slotMask) {
              nbFreeHere = false;
              break;
            }
          }
        }
        if (nbFreeHere) score++;
      }
      legalCands.push({ cand, score, ord: ci });
    }
    legalCands.sort((a, b) => a.score - b.score || a.ord - b.ord);

    assigned[bestIdx] = 1;
    for (let ci = 0; ci < legalCands.length; ci++) {
      const cand = legalCands[ci].cand;

      applyCompiled(bestIdx, ct, cand, 1);

      // 3. Forward Checking:
      //    (a) O(1) 2p-slot capacity check per affected section
      //    (b) Verify every unassigned neighbor still has >= 1 legal placement
      let wipeout = !hasEnough2pCapacity(ct.secIndices);
      if (wipeout) {
        failWeight[bestIdx] += 1;
        forwardCheckPrunes++;
      } else {
        for (let ni = 0; ni < nbs.length; ni++) {
          const nb = nbs[ni];
          if (assigned[nb]) continue;
          if (!hasAnyLegalCandidate(nb)) {
            wipeout = true;
            failWeight[nb] += 1;
            failWeight[bestIdx] += 0.5;
            forwardCheckPrunes++;
            break;
          }
        }
      }

      if (!wipeout) {
        placements.push({ task, day: cand.day, start: cand.start, end: cand.end });
        if (backtrack(placedCount + 1)) return true;
        placements.pop();
        if (nodes > maxNodes || restartedThisRun) {
          applyCompiled(bestIdx, ct, cand, -1);
          assigned[bestIdx] = 0;
          return false;
        }
      }

      applyCompiled(bestIdx, ct, cand, -1);
      backtracks++;
    }
    assigned[bestIdx] = 0;
    return false;
  };

  let solved = false;
  while (!solved && nodes <= maxNodes) {
    restartNodes = 0;
    restartedThisRun = false;
    solved = backtrack(0);
    if (solved) break;
    if (!restartedThisRun) break; // Exhaustively proved unsatisfiable without hitting restart limit or node budget
    // Geometric restart: keep learned failWeight[] and deterministically rotate candidate order
    restartLimit = Math.min(maxNodes, Math.floor(restartLimit * 1.6));
    for (let i = 0; i < n; i++) {
      compiled[i].candidates = seededShuffle(compiled[i].candidates, rng);
    }
  }

  if (!solved) {
    const budgetExhausted = nodes > maxNodes || restartedThisRun;
    return {
      ok: false,
      budgetExhausted,
      nodesExplored: nodes,
      backtracks,
      forwardCheckPrunes,
      deepestUnplacedTask,
      reason: budgetExhausted
        ? `Search node budget (${maxNodes}) exceeded without finding a clash-free placement (search exhausted — unsatisfiability not proven)`
        : 'Exhaustive MRV + Forward-Checking search proved no clash-free timetable exists under the configured hard constraints and room capacities',
    };
  }

  // Expand placements (Elective Blocks expand into synchronized alternative sessions sharing exact day/period!)
  const unallocated: V2UnallocatedSession[] = [];
  for (const { task, day, start, end } of placements) {
    if (task.electiveBlockId && task.electiveAlternatives && task.electiveAlternatives.length > 0) {
      for (const alt of task.electiveAlternatives) {
        unallocated.push({
          _id: `v2sched-${crypto.randomUUID()}`,
          generationVersion: 'V2',
          generationId,
          courseId: alt.courseId,
          courseCode: alt.courseCode,
          courseName: alt.courseName,
          semesterId: task.semesterId,
          semesterNo: task.semesterNo,
          sectionIds: task.sectionIds,
          sectionNames: task.sectionNames,
          combinedClassId: null,
          combinedSectionsLabel: null,
          electiveBlockId: task.electiveBlockId,
          electiveBlockName: task.electiveBlockName ?? null,
          staffIds: alt.staffIds,
          staffNames: alt.staffNames,
          meetingType: task.meetingType,
          weeklySessionFrequency: task.weeklySessionFrequency,
          totalWeeklyPeriods: task.totalWeeklyPeriods,
          periodsPerSession: task.periodsPerSession,
          selectedDistribution: task.selectedDistribution,
          dayOfWeek: day,
          startPeriodNo: start,
          endPeriodNo: end,
        });
      }
    } else {
      unallocated.push({
        _id: `v2sched-${crypto.randomUUID()}`,
        generationVersion: 'V2',
        generationId,
        courseId: task.courseId,
        courseCode: task.courseCode,
        courseName: task.courseName,
        semesterId: task.semesterId,
        semesterNo: task.semesterNo,
        sectionIds: task.sectionIds,
        sectionNames: task.sectionNames,
        combinedClassId: task.combinedClassId,
        combinedSectionsLabel: task.combinedSectionsLabel,
        electiveBlockId: null,
        electiveBlockName: null,
        staffIds: task.staffIds,
        staffNames: task.staffNames,
        meetingType: task.meetingType,
        weeklySessionFrequency: task.weeklySessionFrequency,
        totalWeeklyPeriods: task.totalWeeklyPeriods,
        periodsPerSession: task.periodsPerSession,
        selectedDistribution: task.selectedDistribution,
        dayOfWeek: day,
        startPeriodNo: start,
        endPeriodNo: end,
      });
    }
  }

  return { ok: true, unallocated, nodesExplored: nodes, backtracks, forwardCheckPrunes };
}

/**
 * Counts the number of overlapping (parallel) CST-1154 LAB period-instances across distinct sections.
 * Example: 1 shared 2-period block (Sec A || Sec C on D2:P4-P5) = 2 parallel LAB periods.
 * Two shared 2-period blocks = 4 parallel LAB periods. Zero overlap = 0.
 */
export function countParallelLabPeriods(sessions: readonly V2ScheduledSession[]): number {
  const counts = new Map<string, number>();
  for (const s of sessions) {
    if (s.courseCode.trim().toUpperCase() !== 'CST-1154' || s.meetingType !== 'LAB') continue;
    for (let p = s.startPeriodNo; p <= s.endPeriodNo; p++) {
      const key = `${s.semesterId}|${s.dayOfWeek}|${p}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  let parallel = 0;
  for (const c of counts.values()) {
    if (c > 1) parallel += c - 1;
  }
  return parallel;
}

/**
 * Independent Timetable V2 Solver with multi-attempt novelty enforcement,
 * mathematical infeasibility proving, separated failure classifications,
 * and mandatory independent final validation before returning success.
 */
export function solveTimetableV2(input: SolveTimetableV2Input): SolveTimetableV2Result {
  const tStart = performance.now();
  const generationId = input.generationId ?? `v2gen-${crypto.randomUUID()}`;
  const baseSeed =
    input.randomSeed !== undefined && Number.isFinite(input.randomSeed)
      ? Math.floor(input.randomSeed) >>> 0
      : (Date.now() ^ crypto.randomInt(1, 0x7fffffff)) >>> 0;
  const maxAttempts = input.maxAttempts ?? 25;
  const maxNodesPerAttempt = input.maxNodesPerAttempt ?? 15000;
  const noveltyThreshold = input.noveltyThreshold ?? V2_NOVELTY_THRESHOLD;
  const previousV2History = input.previousV2History ?? [];

  const elapsedMs = () => Number((performance.now() - tStart).toFixed(2));

  const initialBuild = buildV2SessionTasks(input, baseSeed);
  if (initialBuild.issues.length > 0) {
    const needsAcademicReview = initialBuild.issues.some(
      (i) => i.code === 'ODD_LAB_TOTAL' || i.code === 'AMBIGUOUS_COURSE_CODE' || i.code === 'UNRESOLVED_COURSE_CODE',
    );
    const outcome: Exclude<V2SolverOutcome, 'SUCCESS'> = needsAcademicReview
      ? 'ACADEMIC_REVIEW_REQUIRED'
      : 'INVALID_INPUT';
    return {
      ok: false,
      outcome,
      generationId,
      randomSeed: baseSeed,
      reasonCode: needsAcademicReview ? 'ACADEMIC_REVIEW_REQUIRED' : 'INVALID_INPUT_CONFIGURATION',
      message: initialBuild.issues[0].message,
      issues: initialBuild.issues,
      diagnostics: {
        outcome,
        contradictionProven: false,
        searchBudgetExhausted: false,
        constraintsChecked: ['INPUT_CMR_VALIDATION', 'COMBINED_CLASS_VALIDATION', 'TEACHING_ASSIGNMENT_VALIDATION'],
        unplacedRequirements: initialBuild.issues
          .filter((i) => i.courseCode)
          .map((i) => ({
            courseCode: i.courseCode ?? 'UNKNOWN',
            meetingType: 'LECTURE',
            sectionNames: [],
            detail: i.message,
          })),
        nodesExplored: 0,
        maxNodesPerAttempt,
        durationMs: elapsedMs(),
      },
      attemptsUsed: 0,
    };
  }
  if (initialBuild.tasks.length === 0) {
    return {
      ok: false,
      outcome: 'INVALID_INPUT',
      generationId,
      randomSeed: baseSeed,
      reasonCode: 'NO_SCHEDULABLE_UNITS',
      message: `No schedulable units found for Semester ${input.semesterNo} — verify V2 CMRs and V2 Teaching Assignments`,
      issues: [
        {
          code: 'NO_SCHEDULABLE_UNITS',
          category: 'TEACHING_ASSIGNMENT',
          message: `No schedulable units found for Semester ${input.semesterNo}`,
          semesterNo: input.semesterNo,
        },
      ],
      diagnostics: {
        outcome: 'INVALID_INPUT',
        contradictionProven: false,
        searchBudgetExhausted: false,
        constraintsChecked: ['CMR_AND_ASSIGNMENT_EXISTENCE'],
        unplacedRequirements: [],
        nodesExplored: 0,
        maxNodesPerAttempt,
        durationMs: elapsedMs(),
      },
      attemptsUsed: 0,
    };
  }

  // Upfront exact mathematical infeasibility proof check (does NOT weaken any constraint)
  const proof = proveV2Infeasibility(initialBuild.tasks, input.rooms);
  if (proof && proof.proven) {
    return {
      ok: false,
      outcome: 'PROVEN_INFEASIBLE',
      generationId,
      randomSeed: baseSeed,
      reasonCode: proof.reasonCode,
      message: proof.message,
      issues: proof.issues,
      diagnostics: {
        outcome: 'PROVEN_INFEASIBLE',
        contradictionProven: true,
        searchBudgetExhausted: false,
        constraintsChecked: V2_HARD_CONSTRAINTS_CHECKED,
        unplacedRequirements: proof.unplacedRequirements,
        proofSummary: proof.proofSummary,
        nodesExplored: 0,
        maxNodesPerAttempt,
        durationMs: elapsedMs(),
      },
      attemptsUsed: 0,
    };
  }

  let lastOutcome: Exclude<V2SolverOutcome, 'SUCCESS'> = 'SEARCH_EXHAUSTED';
  let lastReasonCode = 'SEARCH_EXHAUSTED';
  let lastMessage = 'Could not generate a valid V2 timetable within search budget';
  let lastIssues: V2ValidationIssue[] = [];
  let totalNodesExplored = 0;
  let totalBacktracks = 0;
  let totalForwardCheckPrunes = 0;
  let anyBudgetExhausted = false;
  let anyCompleteSearchFailed = false;
  let deepestFailedTask: SessionTask | null = null;

  const hasParallelEligibleLab = initialBuild.tasks.some(
    (t) => t.courseCode.trim().toUpperCase() === 'CST-1154' && t.meetingType === 'LAB',
  );
  // Compute theoretical minimum parallel LAB periods for early-stop (purely an optimization bound; never rejects valid schedules!)
  const combinedTotalPeriods = initialBuild.tasks
    .filter((t) => Boolean(t.combinedClassId && t.sectionIds.length > 1))
    .reduce((acc, t) => acc + t.periodsPerSession, 0);
  const cst1154TotalPeriods = initialBuild.tasks
    .filter((t) => t.courseCode.trim().toUpperCase() === 'CST-1154' && t.meetingType === 'LAB')
    .reduce((acc, t) => acc + t.periodsPerSession, 0);
  const theoreticalMinParallel = Math.max(0, cst1154TotalPeriods - Math.max(0, V2_WEEKLY_CAPACITY - combinedTotalPeriods));
  // For 2p-block LABs, if theoreticalMinParallel === 1 (e.g. 12 LAB into 11 slots), one 2p parallel block (2 periods) or 1 staggered period is optimal
  const optimalParallelTarget = theoreticalMinParallel === 0 ? 0 : Math.min(2, theoreticalMinParallel + 1);

  type ValidCandidate = {
    parallelLabPeriods: number;
    result: Extract<SolveTimetableV2Result, { ok: true }>;
  };
  let bestCandidate: ValidCandidate | null = null;
  let validCandidatesEvaluated = 0;
  const maxSoftCandidates = hasParallelEligibleLab ? Math.min(maxAttempts, 8) : 1;

  const externalSessions = input.externalSessions ?? [];

  const finalizeWithResidual = (
    res: Extract<SolveTimetableV2Result, { ok: true }>,
  ): Extract<SolveTimetableV2Result, { ok: true }> => {
    if (!input.includeResidualActivities) return res;
    const academicSessions = res.sessions;
    const residualPlacement = placeResidualActivities({
      generationId,
      semesterId: input.semesterId,
      semesterNo: input.semesterNo,
      academicSessions,
      externalSessions,
      residualRequirements: input.residualRequirements,
    });
    const finalValidation = validateV2Timetable({
      cmrs: input.cmrs,
      combinedClasses: input.combinedClasses,
      electiveBlocks: input.electiveBlocks ?? [],
      teachingAssignments: input.teachingAssignments,
      sessions: residualPlacement.finalSessions,
      rooms: input.rooms,
      externalSessions,
    });
    return {
      ...res,
      sessions: residualPlacement.finalSessions,
      academicSessions,
      residualSessions: residualPlacement.residualSessions,
      residualPlacement,
      validationReport: finalValidation,
    };
  };

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const attemptSeed = (baseSeed + Math.imul(attempt, 2654435761)) >>> 0;
    const { tasks, distributionSummary } =
      attempt === 0 ? initialBuild : buildV2SessionTasks(input, attemptSeed);

    const solved = solveSingleAttempt(
      generationId,
      tasks,
      input.rooms,
      attemptSeed,
      maxNodesPerAttempt,
      externalSessions,
    );
    totalNodesExplored += solved.nodesExplored;
    totalBacktracks += solved.backtracks;
    totalForwardCheckPrunes += solved.forwardCheckPrunes;

    if (!solved.ok) {
      if (solved.deepestUnplacedTask) deepestFailedTask = solved.deepestUnplacedTask;
      if (solved.budgetExhausted) {
        anyBudgetExhausted = true;
        lastOutcome = 'SEARCH_EXHAUSTED';
        lastReasonCode = 'SEARCH_EXHAUSTED';
      } else {
        anyCompleteSearchFailed = true;
        lastOutcome = 'PROVEN_INFEASIBLE';
        lastReasonCode = 'PROVEN_INFEASIBLE';
      }
      lastMessage = solved.reason;
      lastIssues = [{ code: lastReasonCode, category: 'CONSTRAINT', message: solved.reason }];
      continue;
    }

    const roomResult = allocateV2Rooms(solved.unallocated, input.rooms, input.sectionRooms, externalSessions);
    if (!roomResult.ok) {
      lastOutcome = 'SEARCH_EXHAUSTED';
      lastReasonCode = 'ROOM_ALLOCATION_FAILED';
      lastMessage = roomResult.issues[0]?.message ?? 'Room allocation failed';
      lastIssues = roomResult.issues;
      continue;
    }

    const validationReport = validateV2Timetable({
      cmrs: input.cmrs,
      combinedClasses: input.combinedClasses,
      electiveBlocks: input.electiveBlocks ?? [],
      teachingAssignments: input.teachingAssignments,
      sessions: roomResult.sessions,
      rooms: input.rooms,
      externalSessions,
    });
    if (!validationReport.ok) {
      lastOutcome = 'SEARCH_EXHAUSTED';
      lastReasonCode = 'FINAL_VALIDATION_FAILED';
      lastMessage = validationReport.issues[0]?.message ?? 'Final validation failed';
      lastIssues = validationReport.issues;
      continue;
    }

    const fp = computeV2StructuralIdentity(roomResult.sessions);
    const novelty = checkV2Novelty(fp, previousV2History, noveltyThreshold);
    if (!novelty.ok) {
      lastOutcome = 'SEARCH_EXHAUSTED';
      lastReasonCode = novelty.isExactDuplicate ? 'NOVELTY_EXACT_DUPLICATE' : 'NOVELTY_THRESHOLD_NOT_MET';
      lastMessage = novelty.reason ?? 'Candidate did not satisfy V2 novelty threshold';
      lastIssues = [{ code: lastReasonCode, category: 'NOVELTY', message: lastMessage }];
      continue;
    }

    const candidateResult: Extract<SolveTimetableV2Result, { ok: true }> = {
      ok: true,
      outcome: 'SUCCESS',
      generationId,
      randomSeed: attemptSeed,
      sessions: roomResult.sessions,
      structuralIdentity: fp.structuralIdentity,
      structuralEntries: fp.structuralEntries,
      noveltyScore: novelty.minNoveltyScore,
      validationReport,
      distributionSummary,
      diagnostics: {
        outcome: 'SUCCESS',
        contradictionProven: false,
        searchBudgetExhausted: false,
        constraintsChecked: V2_HARD_CONSTRAINTS_CHECKED,
        unplacedRequirements: [],
        nodesExplored: totalNodesExplored,
        backtracks: totalBacktracks,
        forwardCheckPrunes: totalForwardCheckPrunes,
        maxNodesPerAttempt,
        durationMs: elapsedMs(),
      },
      attemptsUsed: attempt + 1,
    };

    if (!hasParallelEligibleLab) {
      return finalizeWithResidual(candidateResult);
    }

    const parallelPeriods = countParallelLabPeriods(roomResult.sessions);
    validCandidatesEvaluated++;
    if (!bestCandidate || parallelPeriods < bestCandidate.parallelLabPeriods) {
      bestCandidate = { parallelLabPeriods: parallelPeriods, result: candidateResult };
    }
    if (bestCandidate.parallelLabPeriods <= optimalParallelTarget || validCandidatesEvaluated >= maxSoftCandidates) {
      return finalizeWithResidual({
        ...bestCandidate.result,
        diagnostics: {
          ...bestCandidate.result.diagnostics,
          nodesExplored: totalNodesExplored,
          backtracks: totalBacktracks,
          forwardCheckPrunes: totalForwardCheckPrunes,
          durationMs: elapsedMs(),
        },
        attemptsUsed: attempt + 1,
      });
    }
  }

  if (bestCandidate) {
    return finalizeWithResidual({
      ...bestCandidate.result,
      diagnostics: {
        ...bestCandidate.result.diagnostics,
        nodesExplored: totalNodesExplored,
        backtracks: totalBacktracks,
        forwardCheckPrunes: totalForwardCheckPrunes,
        durationMs: elapsedMs(),
      },
      attemptsUsed: maxAttempts,
    });
  }

  // Never report PROVEN_INFEASIBLE if any attempt stopped due to node budget exhaustion!
  const finalOutcome: Exclude<V2SolverOutcome, 'SUCCESS'> =
    anyBudgetExhausted ? 'SEARCH_EXHAUSTED' : anyCompleteSearchFailed ? 'PROVEN_INFEASIBLE' : lastOutcome;
  const finalReasonCode =
    finalOutcome === 'SEARCH_EXHAUSTED' && lastReasonCode === 'PROVEN_INFEASIBLE'
      ? 'SEARCH_EXHAUSTED'
      : lastReasonCode;

  return {
    ok: false,
    outcome: finalOutcome,
    generationId,
    randomSeed: baseSeed,
    reasonCode: finalReasonCode,
    message: lastMessage,
    issues: lastIssues,
    diagnostics: {
      outcome: finalOutcome,
      contradictionProven: finalOutcome === 'PROVEN_INFEASIBLE',
      searchBudgetExhausted: anyBudgetExhausted,
      constraintsChecked: V2_HARD_CONSTRAINTS_CHECKED,
      unplacedRequirements: deepestFailedTask
        ? [
            {
              courseCode: deepestFailedTask.courseCode,
              meetingType: deepestFailedTask.meetingType,
              sectionNames: deepestFailedTask.sectionNames,
              detail: `Deepest unplaced session (${deepestFailedTask.periodsPerSession}p ${deepestFailedTask.meetingType})`,
            },
          ]
        : [],
      proofSummary:
        finalOutcome === 'PROVEN_INFEASIBLE'
          ? 'Exhaustive search completed without hitting node budget and found no valid assignment.'
          : undefined,
      nodesExplored: totalNodesExplored,
      backtracks: totalBacktracks,
      forwardCheckPrunes: totalForwardCheckPrunes,
      maxNodesPerAttempt,
      durationMs: elapsedMs(),
    },
    attemptsUsed: maxAttempts,
  };
}
