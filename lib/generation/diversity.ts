// ============================================================================
// lib/generation/diversity.ts
//
// Normalized timetable schedule hashing, structural diversity measurement, and
// soft quality metrics.
//
// Normalizes placements by stable scheduling identity (course, section,
// assignment/group, meeting type, duration, elective group) and compares actual
// placement fields (day, period, room, lecturer). Never treats generation IDs,
// random seeds, or database record ordering as schedule differences.
// ============================================================================

import { createHash } from 'node:crypto';

export interface ComparablePlacement {
  scheduleType: string;
  meetingType?: string | null;
  courseCode: string;
  courseName?: string | null;
  sectionName?: string | null;
  sectionIds: string[];
  staffIds: string[];
  teachingAssignmentId?: string | null;
  teachingGroupId?: string | null;
  dayOfWeek: number;
  startPeriodNo: number;
  endPeriodNo: number;
  roomId?: string | null;
  roomNumber?: string | null;
  semesterNo?: number | null;
  semesterId?: string | null;
  electiveGroup?: string | null;
}

export interface NormalizedPlacement {
  unitKey: string;
  placementKey: string;
  structuralKey: string;
  dayOfWeek: number;
  startPeriodNo: number;
  endPeriodNo: number;
  duration: number;
  room: string | null;
  lecturer: string;
  isLab: boolean;
}

export interface ScheduleDiversityMetrics {
  totalPlacements: number;
  identicalPlacements: number;
  changedPlacements: number;
  changedPercent: number;
  /** Placements whose day or period changed (excludes room-only cosmetic changes). */
  structuralChangedPlacements: number;
  structuralChangedPercent: number;
  dayChanges: number;
  periodChanges: number;
  roomChanges: number;
  lecturerChanges: number;
  labChanges: number;
}

export interface ScheduleSoftQuality {
  activeSectionDays: number;
  totalInternalGaps: number;
  maxPeriodsInDay: number;
}

export function normalizePlacement(row: ComparablePlacement): NormalizedPlacement {
  const duration = row.endPeriodNo - row.startPeriodNo + 1;
  const sections = [...(row.sectionIds ?? [])].sort().join('+');
  const lecturer = [...(row.staffIds ?? [])].sort().join('+');
  const room = row.roomNumber ?? row.roomId ?? null;
  const isLab = row.meetingType === 'LAB';

  const unitKey = JSON.stringify([
    row.scheduleType,
    row.meetingType ?? null,
    row.courseCode,
    sections,
    row.semesterId ?? row.semesterNo ?? null,
    row.teachingAssignmentId ?? null,
    row.teachingGroupId ?? null,
    duration,
    row.electiveGroup ?? null,
  ]);

  const placementKey = JSON.stringify([
    row.dayOfWeek,
    row.startPeriodNo,
    row.endPeriodNo,
    room,
    lecturer,
  ]);

  const structuralKey = JSON.stringify([
    row.dayOfWeek,
    row.startPeriodNo,
    row.endPeriodNo,
    lecturer,
  ]);

  return {
    unitKey,
    placementKey,
    structuralKey,
    dayOfWeek: row.dayOfWeek,
    startPeriodNo: row.startPeriodNo,
    endPeriodNo: row.endPeriodNo,
    duration,
    room,
    lecturer,
    isLab,
  };
}

/**
 * Compute a stable SHA-256 hash over normalized placements only.
 * Independent of generationId, attemptId, row _id, seed, and array order.
 */
export function computeNormalizedScheduleHash(rows: ComparablePlacement[]): string {
  const lines = rows
    .map((r) => {
      const n = normalizePlacement(r);
      return `${n.unitKey}=>${n.placementKey}`;
    })
    .sort()
    .join('\n');
  return createHash('sha256').update(lines, 'utf8').digest('hex');
}

/**
 * Compare two schedules using actual normalized placement data.
 * Matches identical placements within each scheduling-unit bucket first, then
 * pairs remaining placements deterministically to measure day/period/room/
 * lecturer/lab differences.
 */
export function compareSchedules(
  scheduleA: ComparablePlacement[],
  scheduleB: ComparablePlacement[],
): ScheduleDiversityMetrics {
  const normA = scheduleA.map(normalizePlacement);
  const normB = scheduleB.map(normalizePlacement);

  const mapA = new Map<string, NormalizedPlacement[]>();
  const mapB = new Map<string, NormalizedPlacement[]>();

  for (const p of normA) {
    const arr = mapA.get(p.unitKey);
    if (arr) arr.push(p);
    else mapA.set(p.unitKey, [p]);
  }
  for (const p of normB) {
    const arr = mapB.get(p.unitKey);
    if (arr) arr.push(p);
    else mapB.set(p.unitKey, [p]);
  }

  let identicalPlacements = 0;
  let changedPlacements = 0;
  let structuralChangedPlacements = 0;
  let dayChanges = 0;
  let periodChanges = 0;
  let roomChanges = 0;
  let lecturerChanges = 0;
  let labChanges = 0;

  const cmp = (x: NormalizedPlacement, y: NormalizedPlacement) =>
    x.dayOfWeek - y.dayOfWeek ||
    x.startPeriodNo - y.startPeriodNo ||
    x.endPeriodNo - y.endPeriodNo ||
    String(x.room ?? '').localeCompare(String(y.room ?? ''));

  for (const key of new Set([...mapA.keys(), ...mapB.keys()])) {
    const listA = [...(mapA.get(key) ?? [])];
    const listB = [...(mapB.get(key) ?? [])];

    const usedB = new Set<number>();
    const remA: NormalizedPlacement[] = [];

    for (const a of listA) {
      let matchIdx = -1;
      for (let j = 0; j < listB.length; j++) {
        if (!usedB.has(j) && listB[j].placementKey === a.placementKey) {
          matchIdx = j;
          break;
        }
      }
      if (matchIdx >= 0) {
        usedB.add(matchIdx);
        identicalPlacements++;
      } else {
        remA.push(a);
      }
    }

    const remB = listB.filter((_, j) => !usedB.has(j));
    remA.sort(cmp);
    remB.sort(cmp);

    const n = Math.max(remA.length, remB.length);
    for (let i = 0; i < n; i++) {
      const a = remA[i];
      const b = remB[i];
      changedPlacements++;
      if (a && b) {
        const dayChanged = a.dayOfWeek !== b.dayOfWeek;
        const periodChanged =
          a.startPeriodNo !== b.startPeriodNo || a.endPeriodNo !== b.endPeriodNo;
        const roomChanged = a.room !== b.room;
        const lecturerChanged = a.lecturer !== b.lecturer;
        if (dayChanged) dayChanges++;
        if (periodChanged) periodChanges++;
        if (roomChanged) roomChanges++;
        if (lecturerChanged) lecturerChanges++;
        if (dayChanged || periodChanged) {
          structuralChangedPlacements++;
          if (a.isLab || b.isLab) labChanges++;
        } else if (roomChanged && (a.isLab || b.isLab)) {
          labChanges++;
        }
      } else {
        structuralChangedPlacements++;
        dayChanges++;
        periodChanges++;
        roomChanges++;
        if (a?.isLab || b?.isLab) labChanges++;
      }
    }
  }

  const totalPlacements = Math.max(normA.length, normB.length);
  const changedPercent =
    totalPlacements > 0 ? Number(((changedPlacements / totalPlacements) * 100).toFixed(2)) : 0;
  const structuralChangedPercent =
    totalPlacements > 0
      ? Number(((structuralChangedPlacements / totalPlacements) * 100).toFixed(2))
      : 0;

  return {
    totalPlacements,
    identicalPlacements,
    changedPlacements,
    changedPercent,
    structuralChangedPlacements,
    structuralChangedPercent,
    dayChanges,
    periodChanges,
    roomChanges,
    lecturerChanges,
    labChanges,
  };
}

/** Measure soft timetable quality (internal daily gaps and peak daily load). */
export function measureSoftQuality(rows: ComparablePlacement[]): ScheduleSoftQuality {
  const secDayPeriods = new Map<string, Set<number>>();
  for (const r of rows) {
    if (r.scheduleType !== 'COURSE') continue;
    for (const sec of r.sectionIds ?? []) {
      const key = `${r.semesterId ?? r.semesterNo ?? ''}|${sec}|${r.dayOfWeek}`;
      let set = secDayPeriods.get(key);
      if (!set) {
        set = new Set<number>();
        secDayPeriods.set(key, set);
      }
      for (let p = r.startPeriodNo; p <= r.endPeriodNo; p++) set.add(p);
    }
  }

  let activeSectionDays = 0;
  let totalInternalGaps = 0;
  let maxPeriodsInDay = 0;
  for (const [, pset] of secDayPeriods) {
    activeSectionDays++;
    const sorted = [...pset].sort((a, b) => a - b);
    if (sorted.length > maxPeriodsInDay) maxPeriodsInDay = sorted.length;
    if (sorted.length >= 2) {
      const span = sorted[sorted.length - 1] - sorted[0] + 1;
      totalInternalGaps += span - sorted.length;
    }
  }

  return { activeSectionDays, totalInternalGaps, maxPeriodsInDay };
}
