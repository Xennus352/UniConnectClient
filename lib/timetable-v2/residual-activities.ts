import crypto from 'crypto';
import { periodRange, V2_PERIODS_PER_DAY, V2_TEACHING_DAYS } from './constraints';
import type {
  V2FreeCell,
  V2ResidualPlacementResult,
  V2ResidualRequirement,
  V2ResidualShortageDiagnostic,
  V2ScheduledSession,
  V2SectionResidualSummary,
} from './types';

export function isResidualSession(s: Pick<V2ScheduledSession, 'activityKind'>): boolean {
  return s.activityKind === 'LMS' || s.activityKind === 'ASSIGNMENT';
}

export interface SectionFreeCells {
  sectionId: string;
  sectionName: string;
  academicOccupiedPeriods: number;
  freeCells: V2FreeCell[];
}

/**
 * Stage 3: Compute genuinely free timetable cells independently for each section
 * across the official 5-day x 6-period (30-cell) weekly grid.
 * - Combined classes mark all participating sections occupied once per period.
 * - Elective Block alternatives sharing identical slots count once per period (no triple-counting).
 * - Never invents new days or periods.
 */
export function calculateResidualFreeCells(
  academicSessions: readonly V2ScheduledSession[],
  semesterId: string,
): SectionFreeCells[] {
  const sectionNamesById = new Map<string, string>();
  const occupiedBySection = new Map<string, Set<string>>();

  for (const s of academicSessions) {
    if (s.semesterId !== semesterId) continue;
    if (isResidualSession(s)) continue;
    for (let i = 0; i < s.sectionIds.length; i++) {
      const secId = s.sectionIds[i];
      const secName = s.sectionNames[i] ?? secId;
      if (!sectionNamesById.has(secId)) sectionNamesById.set(secId, secName);
      const occ = occupiedBySection.get(secId) ?? new Set<string>();
      for (const p of periodRange(s.startPeriodNo, s.endPeriodNo)) {
        occ.add(`${s.dayOfWeek}:${p}`);
      }
      occupiedBySection.set(secId, occ);
    }
  }

  const orderedSections = [...sectionNamesById.entries()].sort((a, b) =>
    a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]),
  );

  return orderedSections.map(([sectionId, sectionName]) => {
    const occ = occupiedBySection.get(sectionId) ?? new Set<string>();
    const freeCells: V2FreeCell[] = [];
    for (const dayOfWeek of V2_TEACHING_DAYS) {
      for (let periodNo = 1; periodNo <= V2_PERIODS_PER_DAY; periodNo++) {
        if (!occ.has(`${dayOfWeek}:${periodNo}`)) {
          freeCells.push({ dayOfWeek, periodNo });
        }
      }
    }
    return {
      sectionId,
      sectionName,
      academicOccupiedPeriods: occ.size,
      freeCells,
    };
  });
}

/**
 * Deterministic spread ordering: distributes residual cells across distinct days first
 * (round-robin across Days 1..5) to avoid unnecessary consecutive residual periods.
 */
function orderFreeCellsForSpread(cells: readonly V2FreeCell[]): V2FreeCell[] {
  const byDay = new Map<number, V2FreeCell[]>();
  for (const c of cells) {
    const arr = byDay.get(c.dayOfWeek) ?? [];
    arr.push(c);
    byDay.set(c.dayOfWeek, arr);
  }
  for (const arr of byDay.values()) {
    arr.sort((a, b) => a.periodNo - b.periodNo);
  }
  const ordered: V2FreeCell[] = [];
  let round = 0;
  let added = true;
  while (added) {
    added = false;
    for (const day of V2_TEACHING_DAYS) {
      const arr = byDay.get(day);
      if (arr && round < arr.length) {
        ordered.push(arr[round]);
        added = true;
      }
    }
    round++;
  }
  return ordered;
}

export interface PlaceResidualActivitiesInput {
  generationId: string;
  semesterId: string;
  semesterNo: number;
  academicSessions: readonly V2ScheduledSession[];
  externalSessions?: readonly V2ScheduledSession[];
  residualRequirements?: readonly V2ResidualRequirement[];
}

/**
 * Stage 4: Deterministically insert LMS and Assignment ONLY into genuinely free cells
 * after all required academic courses have been placed and validated.
 *
 * Guarantees:
 * - Never overwrites or displaces any academic session.
 * - Checks section, optional lecturer, and optional room occupancy (including externalSessions).
 * - If insufficient free cells remain for explicit requirements, preserves the valid academic
 *   schedule and returns exact per-section shortage diagnostics.
 */
export function placeResidualActivities(
  input: PlaceResidualActivitiesInput,
): V2ResidualPlacementResult {
  const freeBySection = calculateResidualFreeCells(input.academicSessions, input.semesterId);

  // Build global lecturer & room occupancy from academicSessions + externalSessions
  const staffOcc = new Set<string>();
  const roomOcc = new Set<string>();
  for (const s of [...input.academicSessions, ...(input.externalSessions ?? [])]) {
    for (const p of periodRange(s.startPeriodNo, s.endPeriodNo)) {
      for (const stId of s.staffIds) staffOcc.add(`${stId}|${s.dayOfWeek}|${p}`);
      if (s.roomId) roomOcc.add(`${s.roomId}|${s.dayOfWeek}|${p}`);
    }
  }

  const residualSessions: V2ScheduledSession[] = [];
  const sectionSummaries: V2SectionResidualSummary[] = [];
  const shortages: V2ResidualShortageDiagnostic[] = [];

  for (const sec of freeBySection) {
    const explicitReq =
      input.residualRequirements?.find(
        (r) =>
          (r.sectionId && r.sectionId === sec.sectionId) ||
          (r.sectionName && r.sectionName === sec.sectionName),
      ) ?? input.residualRequirements?.find((r) => !r.sectionId && !r.sectionName);

    const requiredLms = explicitReq
      ? Math.max(0, Math.floor(explicitReq.lmsPeriods))
      : Math.ceil(sec.freeCells.length / 2);
    const requiredAssignment = explicitReq
      ? Math.max(0, Math.floor(explicitReq.assignmentPeriods))
      : sec.freeCells.length - requiredLms;

    const reqStaffIds = explicitReq?.staffIds ?? [];
    const reqStaffNames = explicitReq?.staffNames ?? [];
    const reqRoomId = explicitReq?.roomId ?? '';
    const reqRoomNumber = explicitReq?.roomNumber ?? '—';

    // Filter genuinely free cells by optional lecturer & room availability
    const eligible = orderFreeCellsForSpread(sec.freeCells).filter((cell) => {
      for (const stId of reqStaffIds) {
        if (staffOcc.has(`${stId}|${cell.dayOfWeek}|${cell.periodNo}`)) return false;
      }
      if (reqRoomId && roomOcc.has(`${reqRoomId}|${cell.dayOfWeek}|${cell.periodNo}`)) {
        return false;
      }
      return true;
    });

    const totalRequired = requiredLms + requiredAssignment;
    const shortage = Math.max(0, totalRequired - eligible.length);
    if (shortage > 0) {
      shortages.push({
        sectionId: sec.sectionId,
        sectionName: sec.sectionName,
        requiredLmsPeriods: requiredLms,
        requiredAssignmentPeriods: requiredAssignment,
        availableFreeCells: eligible.length,
        shortage,
        message: `Section ${sec.sectionName} requires ${totalRequired} residual periods (${requiredLms} LMS + ${requiredAssignment} Assignment) but only ${eligible.length} eligible free cell(s) remain (shortage: ${shortage}). Academic schedule preserved.`,
      });
    }

    let placedLms = 0;
    let placedAssignment = 0;
    for (const cell of eligible) {
      if (placedLms >= requiredLms && placedAssignment >= requiredAssignment) break;
      // Deterministic alternating placement (LMS first, then ASSIGNMENT)
      let kind: 'LMS' | 'ASSIGNMENT';
      if (placedLms < requiredLms && placedAssignment < requiredAssignment) {
        kind = placedLms <= placedAssignment ? 'LMS' : 'ASSIGNMENT';
      } else if (placedLms < requiredLms) {
        kind = 'LMS';
      } else {
        kind = 'ASSIGNMENT';
      }

      if (kind === 'LMS') placedLms++;
      else placedAssignment++;

      for (const stId of reqStaffIds) staffOcc.add(`${stId}|${cell.dayOfWeek}|${cell.periodNo}`);
      if (reqRoomId) roomOcc.add(`${reqRoomId}|${cell.dayOfWeek}|${cell.periodNo}`);

      residualSessions.push({
        _id: `v2res-${crypto.createHash('sha1').update(`${input.generationId}|${sec.sectionId}|${kind}|D${cell.dayOfWeek}P${cell.periodNo}`).digest('hex').slice(0, 16)}`,
        generationVersion: 'V2',
        generationId: input.generationId,
        courseId: kind === 'LMS' ? 'residual-LMS' : 'residual-ASSIGNMENT',
        courseCode: kind,
        courseName: kind === 'LMS' ? 'LMS (Self-Directed Online Learning)' : 'Assignment',
        semesterId: input.semesterId,
        semesterNo: input.semesterNo,
        sectionIds: [sec.sectionId],
        sectionNames: [sec.sectionName],
        combinedClassId: null,
        combinedSectionsLabel: null,
        electiveBlockId: null,
        electiveBlockName: null,
        staffIds: [...reqStaffIds],
        staffNames: [...reqStaffNames],
        meetingType: 'LECTURE',
        weeklySessionFrequency: kind === 'LMS' ? requiredLms : requiredAssignment,
        totalWeeklyPeriods: kind === 'LMS' ? requiredLms : requiredAssignment,
        periodsPerSession: 1,
        selectedDistribution: `${kind === 'LMS' ? requiredLms : requiredAssignment}x1`,
        dayOfWeek: cell.dayOfWeek,
        startPeriodNo: cell.periodNo,
        endPeriodNo: cell.periodNo,
        roomId: reqRoomId,
        roomNumber: reqRoomNumber,
        roomType: 'CLASS',
        building: input.semesterNo >= 1 && input.semesterNo <= 4 ? 'NEW' : 'MAIN',
        activityKind: kind,
      });
    }

    sectionSummaries.push({
      sectionId: sec.sectionId,
      sectionName: sec.sectionName,
      academicOccupiedPeriods: sec.academicOccupiedPeriods,
      freeCellsBeforeResidual: sec.freeCells.length,
      requiredLmsPeriods: requiredLms,
      placedLmsPeriods: placedLms,
      requiredAssignmentPeriods: requiredAssignment,
      placedAssignmentPeriods: placedAssignment,
      remainingFreeCells: sec.freeCells.length - (placedLms + placedAssignment),
      shortage,
    });
  }

  return {
    ok: shortages.length === 0,
    residualSessions,
    finalSessions: [...input.academicSessions, ...residualSessions],
    sectionSummaries,
    shortages,
  };
}
