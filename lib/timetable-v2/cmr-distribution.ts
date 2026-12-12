import {
  createSeededRng,
  type V2CourseMeetingRequirement,
  type V2MeetingType,
  type V2RoomType,
  type V2SessionSlice,
  type V2SoftTargetStatus,
  type V2ValidationIssue,
} from './types';

export interface ResolveCmrDistributionInput {
  courseCode?: string;
  courseName?: string;
  meetingType: V2MeetingType;
  totalWeeklyPeriods: number;
  weeklySessionFrequency?: number | null;
  periodsPerSession?: number | null;
  seed?: number;
}

export interface ResolveCmrDistributionResult {
  ok: true;
  distribution: V2SessionSlice[];
  distributionSource: 'MANUAL' | 'AUTO';
  effectiveSessionsPerWeek: number;
  effectivePeriodsPerSession: number;
}

export interface ResolveCmrDistributionError {
  ok: false;
  code?: string;
  message: string;
}

export function defaultRoomTypeForMeetingType(meetingType: V2MeetingType): V2RoomType {
  switch (meetingType) {
    case 'LAB':
      return 'LAB';
    case 'PRACTICAL':
      return 'PRACTICAL_LAB';
    case 'LISTENING':
      return 'LANGUAGE_LAB';
    case 'LECTURE':
    default:
      return 'CLASS';
  }
}

export function sumDistributionPeriods(slices: readonly V2SessionSlice[]): number {
  return slices.reduce((acc, s) => acc + s.sessionsPerWeek * s.periodsPerSession, 0);
}

export function sumDistributionSessions(slices: readonly V2SessionSlice[]): number {
  return slices.reduce((acc, s) => acc + s.sessionsPerWeek, 0);
}

/** Format a list of session durations (e.g. [2, 1, 1]) as "2+1+1". */
export function formatDurationsPattern(durations: readonly number[]): string {
  return [...durations].sort((a, b) => b - a).join('+');
}

export function slicesToDurations(slices: readonly V2SessionSlice[]): number[] {
  const out: number[] = [];
  for (const s of slices) {
    for (let i = 0; i < s.sessionsPerWeek; i++) out.push(s.periodsPerSession);
  }
  return out.sort((a, b) => b - a);
}

export function durationsToSlices(durations: readonly number[]): V2SessionSlice[] {
  const counts = new Map<number, number>();
  for (const d of durations) counts.set(d, (counts.get(d) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([periodsPerSession, sessionsPerWeek]) => ({ sessionsPerWeek, periodsPerSession }));
}

/**
 * Enumerate ALL valid 1-period and 2-period session distributions for a given
 * totalWeeklyPeriods and meetingType (up to 5 sessions across 5 teaching days).
 *
 * Phase 2 LAB Rule (Section 9):
 * - ALL LAB sessions must use 2 consecutive periods (no programming vs non-programming distinction).
 * - Even LAB totals -> 2-period blocks only (2 -> [2], 4 -> [2, 2], 6 -> [2, 2, 2]).
 * - Odd LAB totals -> empty list (caller must reject with ODD_LAB_TOTAL).
 */
export function enumerateValidDistributions(
  meetingType: V2MeetingType,
  totalWeeklyPeriods: number,
): number[][] {
  if (!Number.isInteger(totalWeeklyPeriods) || totalWeeklyPeriods < 1 || totalWeeklyPeriods > 10) {
    return [];
  }

  if (meetingType === 'LAB') {
    if (totalWeeklyPeriods % 2 !== 0) return [];
    const count = totalWeeklyPeriods / 2;
    if (count < 1 || count > 5) return [];
    return [Array.from({ length: count }, () => 2)];
  }

  const results: number[][] = [];
  for (let s2 = Math.floor(totalWeeklyPeriods / 2); s2 >= 0; s2--) {
    const s1 = totalWeeklyPeriods - s2 * 2;
    const totalSessions = s2 + s1;
    if (totalSessions >= 1 && totalSessions <= 5) {
      results.push([
        ...Array.from({ length: s2 }, () => 2),
        ...Array.from({ length: s1 }, () => 1),
      ]);
    }
  }
  return results;
}

export interface FlexibleDistributionUnitInput {
  unitKey: string;
  meetingType: V2MeetingType;
  totalWeeklyPeriods: number;
  flexible: boolean;
  lockedSlices?: readonly V2SessionSlice[];
}

export interface SelectedUnitDistributions {
  durationsByUnit: Map<string, number[]>;
  twoPeriodSessions: number;
  onePeriodSessions: number;
  totalSessions: number;
  twoPeriodRatio: number;
  flexibleLectureSessions: number;
  flexibleLectureTwoPeriodSessions: number;
  flexibleLectureOnePeriodSessions: number;
  flexibleLectureTwoPeriodRatio: number;
  mandatoryLabSessions: number;
  mandatoryLabTwoPeriodSessions: number;
  mandatoryLabTwoPeriodRatio: number;
  softTargetStatus: V2SoftTargetStatus;
}

export function classifySoftTargetStatus(
  flexibleSessions: number,
  flexibleTwoPeriodRatio: number,
): V2SoftTargetStatus {
  if (flexibleSessions <= 0) return 'NO_FLEXIBLE_UNITS';
  if (flexibleTwoPeriodRatio > 0.8) return 'ABOVE_SOFT_CAP';
  if (flexibleTwoPeriodRatio >= 0.7 && flexibleTwoPeriodRatio <= 0.75) return 'WITHIN_TARGET';
  if (flexibleTwoPeriodRatio > 0.75) return 'ABOVE_TARGET_UNDER_CAP';
  return 'BELOW_TARGET';
}

/**
 * Seeded soft-preference session distribution selector (Phase 2 & 2.2).
 *
 * - LAB units: strictly 2-consecutive-period blocks (2, 2+2, etc.), tracked separately as mandatory LAB.
 * - Locked manual units: respect explicit user slices.
 * - Flexible LECTURE / Theatre / other eligible units:
 *   Uses seeded PRNG to select valid partitions of totalWeeklyPeriods while softly
 *   steering ONLY the flexible LECTURE 2-period proportion toward 70–75% (soft cap ~80%).
 *   Mandatory LAB sessions NEVER enter the flexible LECTURE denominator or distort scoring.
 *   Never rejects a valid timetable if the soft target cannot be reached.
 */
export function selectSeededUnitDistributions(
  units: readonly FlexibleDistributionUnitInput[],
  seed: number,
  targetTwoPeriodRatio: number = 0.725,
  maxPreferredTwoPeriodRatio: number = 0.8,
): SelectedUnitDistributions {
  const rng = createSeededRng(seed ^ 0x9e3779b9);
  const durationsByUnit = new Map<string, number[]>();

  let mandatoryLab2 = 0;
  let mandatoryLabTotal = 0;
  let fixedOther2 = 0;
  let fixedOther1 = 0;
  let flex2 = 0;
  let flex1 = 0;

  const fixedUnits: FlexibleDistributionUnitInput[] = [];
  const flexUnits: FlexibleDistributionUnitInput[] = [];

  for (const u of units) {
    if (u.meetingType === 'LAB' || (!u.flexible && u.lockedSlices && u.lockedSlices.length > 0)) {
      fixedUnits.push(u);
    } else {
      flexUnits.push(u);
    }
  }

  for (const u of fixedUnits) {
    let durs: number[];
    if (u.meetingType === 'LAB') {
      const valid = enumerateValidDistributions('LAB', u.totalWeeklyPeriods);
      durs = valid[0] ?? slicesToDurations(u.lockedSlices ?? []);
      durationsByUnit.set(u.unitKey, durs);
      for (const d of durs) {
        mandatoryLabTotal++;
        if (d === 2) mandatoryLab2++;
      }
    } else {
      durs = slicesToDurations(u.lockedSlices ?? []);
      durationsByUnit.set(u.unitKey, durs);
      for (const d of durs) {
        if (d === 2) fixedOther2++;
        else fixedOther1++;
      }
    }
  }

  // Shuffle flexible units with seeded RNG so different seeds vary which sections get 2+2 vs 2+1+1
  const shuffledFlex = [...flexUnits].sort(() => rng() - 0.5);

  for (const u of shuffledFlex) {
    const candidates = enumerateValidDistributions(u.meetingType, u.totalWeeklyPeriods);
    if (candidates.length === 0) {
      const fallback = slicesToDurations(u.lockedSlices ?? []);
      durationsByUnit.set(u.unitKey, fallback);
      for (const d of fallback) {
        if (d === 2) flex2++;
        else flex1++;
      }
      continue;
    }
    if (candidates.length === 1) {
      const only = candidates[0];
      durationsByUnit.set(u.unitKey, only);
      for (const d of only) {
        if (d === 2) flex2++;
        else flex1++;
      }
      continue;
    }

    // Score each candidate STRICTLY against the flexible LECTURE ratio (excludes mandatory LAB!)
    // toward 70–75% (soft cap 80%) plus small seeded jitter for regeneration variety.
    const scored = candidates.map((cand) => {
      const add2 = cand.filter((d) => d === 2).length;
      const add1 = cand.length - add2;
      const nextFlexTotal = flex2 + flex1 + cand.length;
      const nextFlexRatio = nextFlexTotal > 0 ? (flex2 + add2) / nextFlexTotal : 0;
      const overCapPenalty =
        nextFlexRatio > maxPreferredTwoPeriodRatio
          ? (nextFlexRatio - maxPreferredTwoPeriodRatio) * 3
          : 0;
      const distFromTarget = Math.abs(nextFlexRatio - targetTwoPeriodRatio);
      const jitter = rng() * 0.14;
      return { cand, add2, add1, score: distFromTarget + overCapPenalty + jitter };
    });

    scored.sort((a, b) => a.score - b.score);
    const chosen = scored[0];
    durationsByUnit.set(u.unitKey, chosen.cand);
    flex2 += chosen.add2;
    flex1 += chosen.add1;
  }

  const flexibleLectureSessions = flex2 + flex1;
  const flexibleLectureTwoPeriodRatio =
    flexibleLectureSessions > 0 ? flex2 / flexibleLectureSessions : 0;
  const mandatoryLabTwoPeriodRatio =
    mandatoryLabTotal > 0 ? mandatoryLab2 / mandatoryLabTotal : 0;

  const twoPeriodSessions = mandatoryLab2 + fixedOther2 + flex2;
  const onePeriodSessions = (mandatoryLabTotal - mandatoryLab2) + fixedOther1 + flex1;
  const totalSessions = twoPeriodSessions + onePeriodSessions;

  return {
    durationsByUnit,
    twoPeriodSessions,
    onePeriodSessions,
    totalSessions,
    twoPeriodRatio: totalSessions > 0 ? twoPeriodSessions / totalSessions : 0,
    flexibleLectureSessions,
    flexibleLectureTwoPeriodSessions: flex2,
    flexibleLectureOnePeriodSessions: flex1,
    flexibleLectureTwoPeriodRatio,
    mandatoryLabSessions: mandatoryLabTotal,
    mandatoryLabTwoPeriodSessions: mandatoryLab2,
    mandatoryLabTwoPeriodRatio,
    softTargetStatus: classifySoftTargetStatus(
      flexibleLectureSessions,
      flexibleLectureTwoPeriodRatio,
    ),
  };
}

/**
 * Resolve a valid session distribution for a V2 CMR record.
 *
 * Rules:
 * 1. Exact totalWeeklyPeriods is ALWAYS preserved — never silently adds or drops periods.
 * 2. Phase 2 LAB Rule: ALL LAB sessions must use 2 consecutive periods (even totals only; odd LAB totals rejected).
 * 3. When the user manually specifies periodsPerSession (and/or weeklySessionFrequency) for non-LAB,
 *    validates exact arithmetic and respects the manual choice.
 * 4. When periodsPerSession is omitted, automatically generates a valid distribution.
 */
export function resolveCmrDistribution(
  input: ResolveCmrDistributionInput,
): ResolveCmrDistributionResult | ResolveCmrDistributionError {
  const { meetingType, totalWeeklyPeriods, weeklySessionFrequency, periodsPerSession, seed } = input;

  if (!Number.isInteger(totalWeeklyPeriods) || totalWeeklyPeriods < 1 || totalWeeklyPeriods > 10) {
    return { ok: false, code: 'INVALID_TOTAL_PERIODS', message: 'totalWeeklyPeriods must be an integer between 1 and 10' };
  }

  // Phase 2 Section 9: ALL LAB sessions MUST use 2 consecutive periods (no programming/non-programming split)
  if (meetingType === 'LAB') {
    if (totalWeeklyPeriods % 2 !== 0) {
      return {
        ok: false,
        code: 'ODD_LAB_TOTAL',
        message: `Odd LAB total (${totalWeeklyPeriods} periods) cannot be represented as 2-consecutive-period blocks under the current Phase 2 LAB rule. Clarification required before allowing a 1-period LAB exception.`,
      };
    }
    const sessions = totalWeeklyPeriods / 2;
    if (sessions > 5) {
      return {
        ok: false,
        code: 'LAB_EXCEEDS_DAYS',
        message: `LAB total ${totalWeeklyPeriods} requires ${sessions} sessions, exceeding 5 teaching days`,
      };
    }
    return {
      ok: true,
      distribution: [{ sessionsPerWeek: sessions, periodsPerSession: 2 }],
      distributionSource: periodsPerSession === 2 ? 'MANUAL' : 'AUTO',
      effectiveSessionsPerWeek: sessions,
      effectivePeriodsPerSession: 2,
    };
  }

  const freq =
    weeklySessionFrequency !== undefined && weeklySessionFrequency !== null
      ? Number(weeklySessionFrequency)
      : null;
  const pps =
    periodsPerSession !== undefined && periodsPerSession !== null
      ? Number(periodsPerSession)
      : null;

  if (freq !== null && (!Number.isInteger(freq) || freq < 1 || freq > 5)) {
    return { ok: false, code: 'INVALID_FREQUENCY', message: 'weeklySessionFrequency must be an integer between 1 and 5' };
  }
  if (pps !== null && (!Number.isInteger(pps) || pps < 1 || pps > 2)) {
    return { ok: false, code: 'INVALID_PPS', message: 'periodsPerSession must be 1 or 2 consecutive periods' };
  }

  // Case 1: Manual periodsPerSession specified
  if (pps !== null) {
    if (freq !== null) {
      if (freq * pps !== totalWeeklyPeriods) {
        return {
          ok: false,
          code: 'DISTRIBUTION_TOTAL_MISMATCH',
          message: `Invalid manual distribution: ${freq} sessions × ${pps} periods = ${freq * pps}, which does not equal totalWeeklyPeriods (${totalWeeklyPeriods})`,
        };
      }
      return {
        ok: true,
        distribution: [{ sessionsPerWeek: freq, periodsPerSession: pps }],
        distributionSource: 'MANUAL',
        effectiveSessionsPerWeek: freq,
        effectivePeriodsPerSession: pps,
      };
    }

    if (totalWeeklyPeriods % pps !== 0) {
      return {
        ok: false,
        code: 'DISTRIBUTION_NOT_DIVISIBLE',
        message: `totalWeeklyPeriods (${totalWeeklyPeriods}) is not divisible by periodsPerSession (${pps})`,
      };
    }
    const derivedSessions = totalWeeklyPeriods / pps;
    if (derivedSessions > 5) {
      return {
        ok: false,
        code: 'EXCEEDS_DAYS',
        message: `Derived weekly sessions (${derivedSessions}) exceeds 5 teaching days per week`,
      };
    }
    return {
      ok: true,
      distribution: [{ sessionsPerWeek: derivedSessions, periodsPerSession: pps }],
      distributionSource: 'MANUAL',
      effectiveSessionsPerWeek: derivedSessions,
      effectivePeriodsPerSession: pps,
    };
  }

  // Case 2: periodsPerSession omitted, frequency specified
  if (freq !== null) {
    const s2 = totalWeeklyPeriods - freq;
    const s1 = freq - s2;
    if (s2 < 0 || s1 < 0) {
      return {
        ok: false,
        code: 'INVALID_FREQUENCY_FOR_TOTAL',
        message: `Cannot distribute ${totalWeeklyPeriods} weekly periods across ${freq} sessions (each session must be 1 or 2 periods)`,
      };
    }
    const slices: V2SessionSlice[] = [];
    if (s2 > 0) slices.push({ sessionsPerWeek: s2, periodsPerSession: 2 });
    if (s1 > 0) slices.push({ sessionsPerWeek: s1, periodsPerSession: 1 });
    return {
      ok: true,
      distribution: slices,
      distributionSource: 'AUTO',
      effectiveSessionsPerWeek: freq,
      effectivePeriodsPerSession: s2 > 0 && s1 === 0 ? 2 : s1 > 0 && s2 === 0 ? 1 : 2,
    };
  }

  // Case 3: Auto-distribute based on meetingType and totalWeeklyPeriods
  if (meetingType === 'LISTENING' || meetingType === 'PRACTICAL') {
    if (totalWeeklyPeriods === 2) {
      return {
        ok: true,
        distribution: [{ sessionsPerWeek: 2, periodsPerSession: 1 }],
        distributionSource: 'AUTO',
        effectiveSessionsPerWeek: 2,
        effectivePeriodsPerSession: 1,
      };
    }
  }

  const candidates = enumerateValidDistributions(meetingType, totalWeeklyPeriods);
  if (candidates.length === 0) {
    return {
      ok: false,
      code: 'NO_VALID_DISTRIBUTION',
      message: `No valid weekly distribution exists for ${totalWeeklyPeriods} periods across 5 days`,
    };
  }

  let chosenDurs = candidates[0];
  if (candidates.length > 1 && seed !== undefined) {
    const rng = createSeededRng(seed);
    chosenDurs = candidates[Math.floor(rng() * candidates.length)];
  }
  const slices = durationsToSlices(chosenDurs);

  return {
    ok: true,
    distribution: slices,
    distributionSource: 'AUTO',
    effectiveSessionsPerWeek: sumDistributionSessions(slices),
    effectivePeriodsPerSession: slices[0].periodsPerSession,
  };
}

export function validateCmrRecord(cmr: V2CourseMeetingRequirement): V2ValidationIssue[] {
  const issues: V2ValidationIssue[] = [];
  if (!cmr.courseId) {
    issues.push({ code: 'CMR_MISSING_COURSE', category: 'CMR', message: 'CMR is missing courseId' });
  }
  if (!cmr.semesterId) {
    issues.push({ code: 'CMR_MISSING_SEMESTER', category: 'CMR', message: 'CMR is missing semesterId', courseCode: cmr.courseCode });
  }
  if (!['LECTURE', 'LAB', 'PRACTICAL', 'LISTENING'].includes(cmr.meetingType)) {
    issues.push({
      code: 'CMR_INVALID_MEETING_TYPE',
      category: 'CMR',
      message: `Invalid meetingType "${cmr.meetingType}"`,
      courseCode: cmr.courseCode,
    });
  }
  if (cmr.meetingType !== 'LECTURE' && cmr.combinedEligible) {
    issues.push({
      code: 'CMR_NON_LECTURE_COMBINED',
      category: 'CMR',
      message: `${cmr.courseCode} (${cmr.meetingType}) cannot be marked combinedEligible — only LECTURE may be combined`,
      courseCode: cmr.courseCode,
    });
  }
  if (cmr.meetingType === 'LAB') {
    if (cmr.totalWeeklyPeriods % 2 !== 0) {
      issues.push({
        code: 'ODD_LAB_TOTAL',
        category: 'CMR',
        message: `${cmr.courseCode} has odd LAB total (${cmr.totalWeeklyPeriods}p) — current Phase 2 LAB rule requires 2-consecutive-period blocks`,
        courseCode: cmr.courseCode,
      });
    }
    for (const slice of cmr.resolvedDistribution ?? []) {
      if (slice.periodsPerSession !== 2) {
        issues.push({
          code: 'LAB_REQUIRES_TWO_CONSECUTIVE_PERIODS',
          category: 'CMR',
          message: `${cmr.courseCode} (LAB) must use 2 consecutive periods per session, got ${slice.periodsPerSession}`,
          courseCode: cmr.courseCode,
        });
      }
    }
  }
  const actualTotal = sumDistributionPeriods(cmr.resolvedDistribution ?? []);
  if (actualTotal !== cmr.totalWeeklyPeriods) {
    issues.push({
      code: 'CMR_TOTAL_MISMATCH',
      category: 'CMR',
      message: `${cmr.courseCode} (${cmr.meetingType}) distribution totals ${actualTotal}p but totalWeeklyPeriods is ${cmr.totalWeeklyPeriods}p`,
      courseCode: cmr.courseCode,
    });
  }
  const totalSessions = sumDistributionSessions(cmr.resolvedDistribution ?? []);
  if (totalSessions < 1 || totalSessions > 5) {
    issues.push({
      code: 'CMR_INVALID_SESSION_COUNT',
      category: 'CMR',
      message: `${cmr.courseCode} (${cmr.meetingType}) has ${totalSessions} weekly sessions (must be 1..5)`,
      courseCode: cmr.courseCode,
    });
  }
  for (const slice of cmr.resolvedDistribution ?? []) {
    if (slice.periodsPerSession < 1 || slice.periodsPerSession > 2 || slice.sessionsPerWeek < 1) {
      issues.push({
        code: 'CMR_INVALID_SLICE',
        category: 'CMR',
        message: `${cmr.courseCode} has invalid slice ${slice.sessionsPerWeek}x${slice.periodsPerSession}p`,
        courseCode: cmr.courseCode,
      });
    }
  }
  return issues;
}
