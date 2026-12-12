import crypto from 'crypto';
import type { V2ScheduledSession } from './types';

export const V2_NOVELTY_THRESHOLD = 0.2; // 20% structural novelty threshold

export interface V2NoveltyFingerprint {
  /** SHA-256 hash of canonical sorted structural entries (excludes _id, generationId, seed, room, row order). */
  structuralIdentity: string;
  /** Canonical sorted structural entry strings for symmetric-difference novelty calculation. */
  structuralEntries: string[];
}

export interface V2NoveltyCheckResult {
  ok: boolean;
  isExactDuplicate: boolean;
  minNoveltyScore: number; // 0..1 (1 = completely novel / no prior V2 history)
  comparedCount: number;
  reason?: string;
}

/**
 * Compute canonical V2 structural identity.
 *
 * Includes:
 * - Course, Semester, sorted Sections, Combined Class ID, sorted Assigned Lecturer IDs,
 *   Meeting Type, Day, Start Period, Duration (periodsPerSession).
 *
 * Excludes:
 * - MongoDB _id, Generation ID, Random Seed, Room, Row Order.
 */
export function computeV2StructuralIdentity(
  sessions: readonly V2ScheduledSession[],
): V2NoveltyFingerprint {
  const entries = sessions
    .map((s) => {
      const secs = [...new Set(s.sectionIds)].sort().join('+');
      const staff = [...new Set(s.staffIds)].sort().join(',');
      const dur = s.endPeriodNo - s.startPeriodNo + 1;
      return [
        s.courseId,
        s.semesterId,
        secs,
        s.combinedClassId ?? 'SINGLE',
        staff,
        s.meetingType,
        `D${s.dayOfWeek}`,
        `P${s.startPeriodNo}`,
        `DUR${dur}`,
      ].join('|');
    })
    .sort();

  const structuralIdentity = crypto
    .createHash('sha256')
    .update(entries.join('\n'))
    .digest('hex');

  return { structuralIdentity, structuralEntries: entries };
}

/**
 * Symmetric-difference novelty distance between two sorted structural entry lists (0..1).
 * 0.0 = identical; 1.0 = completely disjoint.
 */
export function computeV2NoveltyDistance(
  entriesA: readonly string[],
  entriesB: readonly string[],
): number {
  const setA = new Set(entriesA);
  const setB = new Set(entriesB);
  const union = new Set([...setA, ...setB]);
  if (union.size === 0) return 0;
  let shared = 0;
  for (const item of setA) {
    if (setB.has(item)) shared++;
  }
  return 1 - shared / union.size;
}

/**
 * Check candidate novelty strictly against previous V2 generations ONLY (never V1).
 */
export function checkV2Novelty(
  candidate: V2NoveltyFingerprint,
  previousV2History: readonly { structuralIdentity: string; structuralEntries: string[] }[],
  threshold: number = V2_NOVELTY_THRESHOLD,
): V2NoveltyCheckResult {
  if (previousV2History.length === 0) {
    return {
      ok: true,
      isExactDuplicate: false,
      minNoveltyScore: 1,
      comparedCount: 0,
    };
  }

  let minNovelty = 1;
  for (const prev of previousV2History) {
    if (prev.structuralIdentity === candidate.structuralIdentity) {
      return {
        ok: false,
        isExactDuplicate: true,
        minNoveltyScore: 0,
        comparedCount: previousV2History.length,
        reason: 'Exact structural duplicate of a previous V2 generation',
      };
    }
    const dist = computeV2NoveltyDistance(candidate.structuralEntries, prev.structuralEntries);
    if (dist < minNovelty) minNovelty = dist;
  }

  if (minNovelty < threshold) {
    return {
      ok: false,
      isExactDuplicate: false,
      minNoveltyScore: minNovelty,
      comparedCount: previousV2History.length,
      reason: `Structural novelty ${(minNovelty * 100).toFixed(1)}% is below required ${(threshold * 100).toFixed(0)}% threshold`,
    };
  }

  return {
    ok: true,
    isExactDuplicate: false,
    minNoveltyScore: minNovelty,
    comparedCount: previousV2History.length,
  };
}
