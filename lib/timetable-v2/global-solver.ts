import crypto from 'crypto';
import { V2_MAX_LAB_BLOCKS_PER_ROOM_PER_WEEK } from './constraints';
import { solveTimetableV2 } from './solver';
import type {
  V2GenerationMode,
  V2GlobalGenerationResult,
  V2GlobalSemesterInput,
  V2GlobalSemesterResult,
  V2RoomRef,
  V2ScheduledSession,
  V2SectionRoomRef,
  V2ValidationIssue,
} from './types';

export interface SolveGlobalTimetableV2Input {
  semesters: readonly V2GlobalSemesterInput[];
  officialRooms: readonly V2RoomRef[];
  sectionRooms: readonly V2SectionRoomRef[];
  mode: V2GenerationMode;
  /** Strictly allowed ONLY when mode === 'SIMULATION'. Creates temporary in-memory LAB rooms (never persisted). */
  hypotheticalExtraLabs?: number;
  includeResidualActivities?: boolean;
  randomSeed?: number;
  maxGlobalSeedRounds?: number;
}

/**
 * Generates strictly temporary, in-memory hypothetical Computer Lab rooms for SIMULATION mode.
 * Never persisted to the database and always marked `isHypothetical: true`.
 */
export function buildHypotheticalLabRooms(count: number): V2RoomRef[] {
  const safeCount = Math.max(0, Math.min(10, Math.floor(count)));
  const out: V2RoomRef[] = [];
  for (let i = 1; i <= safeCount; i++) {
    out.push({
      _id: `sim-hypothetical-lab-${i}`,
      roomNumber: `SIM-LAB-${i}`,
      roomType: 'LAB',
      building: 'MAIN',
      capacity: 50,
      isActive: true,
      isHypothetical: true,
    });
  }
  return out;
}

/**
 * Verifies zero global cross-semester lecturer & physical room conflicts across all academic sessions.
 */
export function auditGlobalResourceConflicts(sessions: readonly V2ScheduledSession[]): {
  lecturerConflicts: V2ValidationIssue[];
  roomConflicts: V2ValidationIssue[];
} {
  const staffMap = new Map<string, V2ScheduledSession>();
  const roomMap = new Map<string, V2ScheduledSession>();
  const lecturerConflicts: V2ValidationIssue[] = [];
  const roomConflicts: V2ValidationIssue[] = [];

  for (const s of sessions) {
    if (s.activityKind === 'LMS' || s.activityKind === 'ASSIGNMENT') continue;
    for (let p = s.startPeriodNo; p <= s.endPeriodNo; p++) {
      for (const stId of s.staffIds) {
        const k = `${stId}|D${s.dayOfWeek}:P${p}`;
        const prev = staffMap.get(k);
        if (prev) {
          lecturerConflicts.push({
            code: 'GLOBAL_LECTURER_CLASH',
            category: 'CONSTRAINT',
            message: `Global lecturer clash (${stId}) at D${s.dayOfWeek}:P${p}: Sem ${prev.semesterNo} ${prev.courseCode} vs Sem ${s.semesterNo} ${s.courseCode}`,
            courseCode: s.courseCode,
            semesterNo: s.semesterNo,
            dayOfWeek: s.dayOfWeek,
            periodNo: p,
          });
        } else {
          staffMap.set(k, s);
        }
      }
      if (s.roomId) {
        const rk = `${s.roomId}|D${s.dayOfWeek}:P${p}`;
        const prev = roomMap.get(rk);
        if (prev) {
          roomConflicts.push({
            code: 'GLOBAL_ROOM_CLASH',
            category: 'ROOM',
            message: `Global room clash (${s.roomNumber || s.roomId}) at D${s.dayOfWeek}:P${p}: Sem ${prev.semesterNo} ${prev.courseCode} vs Sem ${s.semesterNo} ${s.courseCode}`,
            courseCode: s.courseCode,
            semesterNo: s.semesterNo,
            dayOfWeek: s.dayOfWeek,
            periodNo: p,
          });
        } else {
          roomMap.set(rk, s);
        }
      }
    }
  }

  return { lecturerConflicts, roomConflicts };
}

/**
 * Exact mathematical estimate of total 2-period Computer Lab blocks required across selected semesters
 * (accounting for Year 5 Elective Block simultaneous 3-lab physical room requirement without double-counting).
 */
function countRequiredGlobalLab2pBlocks(semesters: readonly V2GlobalSemesterInput[]): number {
  let totalBlocks = 0;
  for (const sem of semesters) {
    const activeEbs = (sem.electiveBlocks ?? []).filter(
      (b) => b.status === 'active' && b.semesterId === sem.semesterId && b.meetingType === 'LAB',
    );
    const ebCourseIds = new Set<string>();
    for (const eb of activeEbs) {
      for (const alt of eb.alternatives) ebCourseIds.add(alt.courseId);
      const blocksPerAlt = Math.floor(eb.requiredPeriods / 2);
      totalBlocks += eb.sectionIds.length * eb.alternatives.length * blocksPerAlt;
    }

    for (const cmr of sem.cmrs) {
      if (cmr.semesterId !== sem.semesterId || cmr.meetingType !== 'LAB') continue;
      if (ebCourseIds.has(cmr.courseId)) continue;
      const blocksPerSec = Math.floor(cmr.totalWeeklyPeriods / 2);
      const matchingTas = sem.teachingAssignments.filter(
        (ta) =>
          ta.semesterId === sem.semesterId &&
          ta.courseId === cmr.courseId &&
          (!cmr.sectionId || ta.sectionId === cmr.sectionId),
      );
      const distinctSections = new Set(matchingTas.map((t) => t.sectionId));
      totalBlocks += Math.max(1, distinctSections.size) * blocksPerSec;
    }
  }
  return totalBlocks;
}

/**
 * Global Multi-Semester Timetable Generation Orchestrator (Phase 2.8).
 *
 * - MODE A ('OFFICIAL'): Strictly official DB room inventory only; rejects hypothetical rooms.
 * - MODE B ('SIMULATION'): Permits temporary in-memory hypothetical LAB rooms; result marked
 *   `SIMULATION_ONLY` (`publishable: false`), never persisted as official timetable.
 * - Schedules selected semesters under shared global lecturer & physical room occupancy,
 *   places LMS/Assignment strictly into residual free cells after academic validation,
 *   and validates global cross-semester exclusivity before returning.
 */
export function solveGlobalTimetableV2(
  input: SolveGlobalTimetableV2Input,
): V2GlobalGenerationResult {
  const t0 = performance.now();
  const elapsedMs = () => Number((performance.now() - t0).toFixed(2));
  const selectedSemesters = input.semesters.map((s) => s.semesterNo).sort((a, b) => a - b);
  const officialActiveLabs = input.officialRooms.filter(
    (r) => r.isActive && r.roomType === 'LAB' && !r.isHypothetical,
  );
  const officialLabRoomCount = officialActiveLabs.length;
  const requestedExtraLabs = Math.max(0, Math.floor(input.hypotheticalExtraLabs ?? 0));
  const simulationOnly = input.mode === 'SIMULATION';

  // Hard guard: OFFICIAL mode can NEVER use hypothetical rooms
  if (input.mode === 'OFFICIAL' && requestedExtraLabs > 0) {
    const msg = 'OFFICIAL generation mode cannot use hypothetical rooms; switch explicitly to SIMULATION mode.';
    return {
      ok: false,
      outcome: 'INVALID_INPUT',
      mode: input.mode,
      simulationOnly: false,
      statusTag: 'OFFICIAL',
      publishable: false,
      selectedSemesters,
      officialLabRoomCount,
      hypotheticalLabRoomCount: 0,
      effectiveLabRoomCount: officialLabRoomCount,
      hypotheticalRoomIds: [],
      globalLecturerConflicts: 0,
      globalRoomConflicts: 0,
      semesters: [],
      labRoomPeriodUtilization: {},
      reasonCode: 'OFFICIAL_MODE_HYPOTHETICAL_FORBIDDEN',
      message: msg,
      issues: [{ code: 'OFFICIAL_MODE_HYPOTHETICAL_FORBIDDEN', category: 'ROOM', message: msg }],
      totalNodesExplored: 0,
      durationMs: elapsedMs(),
    };
  }

  if (input.semesters.length === 0) {
    const msg = 'At least one semester must be selected for global generation.';
    return {
      ok: false,
      outcome: 'INVALID_INPUT',
      mode: input.mode,
      simulationOnly,
      statusTag: simulationOnly ? 'SIMULATION_ONLY' : 'OFFICIAL',
      publishable: false,
      selectedSemesters: [],
      officialLabRoomCount,
      hypotheticalLabRoomCount: 0,
      effectiveLabRoomCount: officialLabRoomCount,
      hypotheticalRoomIds: [],
      globalLecturerConflicts: 0,
      globalRoomConflicts: 0,
      semesters: [],
      labRoomPeriodUtilization: {},
      reasonCode: 'NO_SEMESTERS_SELECTED',
      message: msg,
      issues: [{ code: 'NO_SEMESTERS_SELECTED', category: 'CONSTRAINT', message: msg }],
      totalNodesExplored: 0,
      durationMs: elapsedMs(),
    };
  }

  const hypotheticalLabs = simulationOnly ? buildHypotheticalLabRooms(requestedExtraLabs) : [];
  const effectiveRooms: V2RoomRef[] = [
    ...input.officialRooms.filter((r) => !r.isHypothetical),
    ...hypotheticalLabs,
  ];
  const effectiveLabRoomCount = officialLabRoomCount + hypotheticalLabs.length;

  // Stage 2: Upfront exact global Computer Lab capacity proof
  // Under approved V1-compatible LAB rules (P1-P2, P2-P3, P3-P4, P4-P5, P5-P6),
  // each LAB room supports at most 3 disjoint 2-period blocks/day × 5 days = 15 theoretical blocks/week.
  const requiredLabBlocks = countRequiredGlobalLab2pBlocks(input.semesters);
  const maxGlobalLabBlocks = effectiveLabRoomCount * V2_MAX_LAB_BLOCKS_PER_ROOM_PER_WEEK;
  if (requiredLabBlocks > maxGlobalLabBlocks) {
    const deficit = requiredLabBlocks - maxGlobalLabBlocks;
    const minExtraLabs = Math.ceil(deficit / V2_MAX_LAB_BLOCKS_PER_ROOM_PER_WEEK);
    const msg =
      `Global Computer LAB capacity proven infeasible (${requiredLabBlocks} required 2p LAB blocks > ${maxGlobalLabBlocks} theoretical max 2p slots across ${effectiveLabRoomCount} active LAB room(s) at ${V2_MAX_LAB_BLOCKS_PER_ROOM_PER_WEEK} blocks/room/week; deficit = ${deficit} blocks / ${deficit * 2} room-periods). ` +
      `Minimum additional Computer LAB rooms needed: ${minExtraLabs}.`;
    return {
      ok: false,
      outcome: 'PROVEN_INFEASIBLE',
      mode: input.mode,
      simulationOnly,
      statusTag: simulationOnly ? 'SIMULATION_ONLY' : 'OFFICIAL',
      publishable: false,
      selectedSemesters,
      officialLabRoomCount,
      hypotheticalLabRoomCount: hypotheticalLabs.length,
      effectiveLabRoomCount,
      hypotheticalRoomIds: hypotheticalLabs.map((r) => r._id),
      globalLecturerConflicts: 0,
      globalRoomConflicts: 0,
      semesters: [],
      labRoomPeriodUtilization: {},
      reasonCode: 'PROVEN_INFEASIBLE_GLOBAL_LAB_CAPACITY',
      message: msg,
      issues: [{ code: 'PROVEN_INFEASIBLE_GLOBAL_LAB_CAPACITY', category: 'ROOM', message: msg }],
      totalNodesExplored: 0,
      durationMs: elapsedMs(),
    };
  }

  // Order semesters tightest-first: highest LAB/Elective demand first (e.g. Sem 5 -> Sem 1 -> Sem 3)
  const orderedSemesters = [...input.semesters].sort((a, b) => {
    const aEb = (a.electiveBlocks ?? []).filter((e) => e.status === 'active').length;
    const bEb = (b.electiveBlocks ?? []).filter((e) => e.status === 'active').length;
    if (bEb !== aEb) return bEb - aEb;
    const aComb = a.combinedClasses.length;
    const bComb = b.combinedClasses.length;
    if (bComb !== aComb) return bComb - aComb;
    return a.semesterNo - b.semesterNo;
  });

  const baseSeed =
    input.randomSeed !== undefined && Number.isFinite(input.randomSeed)
      ? Math.floor(input.randomSeed) >>> 0
      : 20262800;
  const maxRounds = Math.max(1, Math.min(12, input.maxGlobalSeedRounds ?? 8));
  let totalNodesExplored = 0;
  let lastFailMsg = 'Global scheduling did not find a clash-free multi-semester timetable within the round budget';
  let lastFailIssues: V2ValidationIssue[] = [];

  for (let round = 1; round <= maxRounds; round++) {
    const accumulatedAcademic: V2ScheduledSession[] = [];
    const semResults: V2GlobalSemesterResult[] = [];
    let roundFailed = false;

    for (const sem of orderedSemesters) {
      const semSeed = (baseSeed + Math.imul(round, 10007) + sem.semesterNo) >>> 0;
      const res = solveTimetableV2({
        generationId: `v2gen-${simulationOnly ? 'sim-' : ''}${crypto.randomUUID()}`,
        semesterId: sem.semesterId,
        semesterNo: sem.semesterNo,
        cmrs: sem.cmrs,
        combinedClasses: sem.combinedClasses,
        electiveBlocks: sem.electiveBlocks ?? [],
        teachingAssignments: sem.teachingAssignments,
        rooms: effectiveRooms,
        sectionRooms: input.sectionRooms,
        previousV2History: simulationOnly ? [] : (sem.previousV2History ?? []),
        externalSessions: accumulatedAcademic,
        includeResidualActivities: input.includeResidualActivities !== false,
        residualRequirements: sem.residualRequirements,
        randomSeed: semSeed,
      });
      totalNodesExplored += res.diagnostics.nodesExplored;

      if (!res.ok || !res.validationReport.ok) {
        roundFailed = true;
        lastFailMsg = `Semester ${sem.semesterNo}: ${res.ok ? res.validationReport.issues[0]?.message : res.message}`;
        lastFailIssues = res.ok ? res.validationReport.issues : res.issues;
        break;
      }

      const academic = res.academicSessions ?? res.sessions.filter((s) => s.activityKind !== 'LMS' && s.activityKind !== 'ASSIGNMENT');
      accumulatedAcademic.push(...academic);
      semResults.push({
        semesterId: sem.semesterId,
        semesterNo: sem.semesterNo,
        generationId: res.generationId,
        randomSeed: res.randomSeed,
        academicSessions: academic,
        residualSessions: res.residualSessions ?? [],
        sessions: res.sessions,
        residualPlacement: res.residualPlacement,
        structuralIdentity: res.structuralIdentity,
        structuralEntries: res.structuralEntries,
        noveltyScore: res.noveltyScore,
        validationReport: res.validationReport,
        distributionSummary: res.distributionSummary,
        nodesExplored: res.diagnostics.nodesExplored,
        durationMs: res.diagnostics.durationMs,
      });
    }

    if (roundFailed) continue;

    // Stage 5 & 6 & 9: Independent global cross-semester lecturer & physical room verification
    const globalAudit = auditGlobalResourceConflicts(accumulatedAcademic);
    if (globalAudit.lecturerConflicts.length > 0 || globalAudit.roomConflicts.length > 0) {
      lastFailMsg = 'Global cross-semester validation detected resource conflict';
      lastFailIssues = [...globalAudit.lecturerConflicts, ...globalAudit.roomConflicts];
      continue;
    }

    const labRoomPeriodUtilization: Record<string, number> = {};
    for (const s of accumulatedAcademic) {
      if (s.roomType === 'LAB' && s.roomNumber) {
        labRoomPeriodUtilization[s.roomNumber] =
          (labRoomPeriodUtilization[s.roomNumber] ?? 0) + s.periodsPerSession;
      }
    }

    semResults.sort((a, b) => a.semesterNo - b.semesterNo);
    return {
      ok: true,
      outcome: 'SUCCESS',
      mode: input.mode,
      simulationOnly,
      statusTag: simulationOnly ? 'SIMULATION_ONLY' : 'OFFICIAL',
      publishable: !simulationOnly,
      selectedSemesters,
      officialLabRoomCount,
      hypotheticalLabRoomCount: hypotheticalLabs.length,
      effectiveLabRoomCount,
      hypotheticalRoomIds: hypotheticalLabs.map((r) => r._id),
      globalLecturerConflicts: 0,
      globalRoomConflicts: 0,
      semesters: semResults,
      labRoomPeriodUtilization,
      issues: [],
      totalNodesExplored,
      durationMs: elapsedMs(),
    };
  }

  return {
    ok: false,
    outcome: 'SEARCH_EXHAUSTED',
    mode: input.mode,
    simulationOnly,
    statusTag: simulationOnly ? 'SIMULATION_ONLY' : 'OFFICIAL',
    publishable: false,
    selectedSemesters,
    officialLabRoomCount,
    hypotheticalLabRoomCount: hypotheticalLabs.length,
    effectiveLabRoomCount,
    hypotheticalRoomIds: hypotheticalLabs.map((r) => r._id),
    globalLecturerConflicts: 0,
    globalRoomConflicts: 0,
    semesters: [],
    labRoomPeriodUtilization: {},
    reasonCode: 'GLOBAL_SEARCH_EXHAUSTED',
    message: lastFailMsg,
    issues: lastFailIssues.length > 0 ? lastFailIssues : [{ code: 'GLOBAL_SEARCH_EXHAUSTED', category: 'CONSTRAINT', message: lastFailMsg }],
    totalNodesExplored,
    durationMs: elapsedMs(),
  };
}
