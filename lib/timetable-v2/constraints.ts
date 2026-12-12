import type {
  V2CombinedClass,
  V2ElectiveBlock,
  V2MeetingType,
  V2ScheduledSession,
  V2ValidationIssue,
} from './types';

export const V2_TEACHING_DAYS = [1, 2, 3, 4, 5] as const;
export const V2_PERIODS_PER_DAY = 6;
/** Valid starting periods for non-LAB 1-period and 2-period sessions (never crosses lunch between P3 and P4). */
export const V2_VALID_START_PERIODS: Record<1 | 2, readonly number[]> = {
  1: [1, 2, 3, 4, 5, 6],
  2: [1, 2, 4, 5],
};

/**
 * Approved V1-compatible valid starting periods for 2-teaching-period Computer LAB sessions:
 * P1-P2, P2-P3, P3-P4 (crosses 12:00-13:00 lunch break; 2 teaching periods), P4-P5, P5-P6.
 */
export const V2_VALID_LAB_2P_START_PERIODS: readonly number[] = [1, 2, 3, 4, 5];

/** Theoretical maximum 2-period Computer LAB blocks per room per day (P1-P2, P3-P4, P5-P6). */
export const V2_MAX_LAB_BLOCKS_PER_ROOM_PER_DAY = 3;
/** Theoretical maximum 2-period Computer LAB blocks per room per week (5 days × 3 blocks/day = 15). */
export const V2_MAX_LAB_BLOCKS_PER_ROOM_PER_WEEK =
  V2_TEACHING_DAYS.length * V2_MAX_LAB_BLOCKS_PER_ROOM_PER_DAY;

/**
 * Single source of truth for valid session start periods across solver, validation, and capacity logic.
 * - 2-period Computer LAB sessions: [1, 2, 3, 4, 5] (allows P3-P4 lunch-spanning session).
 * - All other sessions (1p or non-LAB 2p): V2_VALID_START_PERIODS[periodsPerSession].
 */
export function getValidStartPeriods(
  meetingType: V2MeetingType,
  periodsPerSession: 1 | 2,
): readonly number[] {
  if (periodsPerSession === 2 && meetingType === 'LAB') {
    return V2_VALID_LAB_2P_START_PERIODS;
  }
  return V2_VALID_START_PERIODS[periodsPerSession];
}

/**
 * Lunch-spanning P3-P4 (P3: 11:00-12:00, Lunch: 12:00-13:00, P4: 13:00-14:00) is approved
 * strictly for 2-teaching-period Computer LAB sessions. Lunch is never counted as a teaching period.
 */
export function isLunchCrossingAllowed(
  meetingType: V2MeetingType,
  startPeriodNo: number,
  endPeriodNo: number,
): boolean {
  return meetingType === 'LAB' && startPeriodNo === 3 && endPeriodNo === 4;
}

export interface PlacementCandidate {
  courseId: string;
  courseCode: string;
  semesterId: string;
  semesterNo: number;
  sectionIds: string[];
  combinedClassId: string | null;
  staffIds: string[];
  meetingType: V2MeetingType;
  dayOfWeek: number;
  startPeriodNo: number;
  endPeriodNo: number;
}

export function periodRange(startPeriodNo: number, endPeriodNo: number): number[] {
  const out: number[] = [];
  for (let p = startPeriodNo; p <= endPeriodNo; p++) out.push(p);
  return out;
}

export function crossesLunchBreak(startPeriodNo: number, endPeriodNo: number): boolean {
  return startPeriodNo <= 3 && endPeriodNo >= 4;
}

/**
 * Same Course + Same Semester + Same Day + Same Period key.
 * Two sessions with the same key are REJECTED unless they are the exact same
 * valid Combined LECTURE class.
 */
export function courseSemesterSlotKey(
  courseId: string,
  semesterId: string,
  dayOfWeek: number,
  periodNo: number,
): string {
  return `${courseId}|${semesterId}|${dayOfWeek}|${periodNo}`;
}

export function isValidCombinedLectureException(
  a: PlacementCandidate,
  b: PlacementCandidate,
  combinedClassById?: Map<string, V2CombinedClass>,
): boolean {
  if (a.meetingType !== 'LECTURE' || b.meetingType !== 'LECTURE') return false;
  if (!a.combinedClassId || !b.combinedClassId) return false;
  if (a.combinedClassId !== b.combinedClassId) return false;
  if (a.courseId !== b.courseId || a.semesterId !== b.semesterId) return false;

  const sortedA = [...new Set(a.sectionIds)].sort().join(',');
  const sortedB = [...new Set(b.sectionIds)].sort().join(',');
  if (sortedA !== sortedB) return false;

  if (combinedClassById) {
    const cc = combinedClassById.get(a.combinedClassId);
    if (!cc || cc.meetingType !== 'LECTURE') return false;
    if (cc.courseId !== a.courseId || cc.semesterId !== a.semesterId) return false;
    const expectedSections = [...new Set(cc.sectionIds)].sort().join(',');
    if (expectedSections !== sortedA) return false;
  }

  return true;
}

/**
 * Authoritative CST-1154 Parallel Distinct-Lecturer LAB Exception:
 * CST-1154 LAB sections with DIFFERENT assigned lecturers (e.g. Sec A -> Dr. Nang Kham Soe
 * vs Sec B or Sec C -> Daw Nilar Soe) MAY run in parallel in distinct Computer Labs.
 * Sections sharing a lecturer (e.g. Sec B & Sec C -> Daw Nilar Soe) or sharing a section
 * must NEVER overlap.
 */
export function isApprovedParallelDistinctLecturerLab(
  a: Pick<V2ScheduledSession, 'courseCode' | 'semesterId' | 'meetingType' | 'sectionIds' | 'staffIds'>,
  b: Pick<V2ScheduledSession, 'courseCode' | 'semesterId' | 'meetingType' | 'sectionIds' | 'staffIds'>,
): boolean {
  if (a.semesterId !== b.semesterId) return false;
  if (a.courseCode.trim().toUpperCase() !== 'CST-1154' || b.courseCode.trim().toUpperCase() !== 'CST-1154') {
    return false;
  }
  if (a.meetingType !== 'LAB' || b.meetingType !== 'LAB') return false;
  if (a.staffIds.length === 0 || b.staffIds.length === 0) return false;
  const sharesSection = a.sectionIds.some((sid) => b.sectionIds.includes(sid));
  if (sharesSection) return false;
  const sharesStaff = a.staffIds.some((st) => b.staffIds.includes(st));
  if (sharesStaff) return false;
  return true;
}

/**
 * Authoritative CST-1154 Parallel LAB Validator:
 * - Allows CST-1154 parallel LAB across distinct sections ONLY when their assigned lecturers are disjoint
 *   (e.g. Sec A [Dr. Nang Kham Soe] + Sec B or Sec C [Daw Nilar Soe]).
 * - Strictly REJECTS parallel CST-1154 LAB when sections share a lecturer (e.g. Sec B + Sec C [Daw Nilar Soe])
 *   or share a section.
 */
export function validateCst1154NoParallelLab(
  sessions: readonly V2ScheduledSession[],
): V2ValidationIssue[] {
  const issues: V2ValidationIssue[] = [];
  const occ = new Map<string, V2ScheduledSession[]>();

  for (const s of sessions) {
    if (s.courseCode.trim().toUpperCase() !== 'CST-1154' || s.meetingType !== 'LAB') continue;
    for (const p of periodRange(s.startPeriodNo, s.endPeriodNo)) {
      const k = `${s.semesterId}|${s.dayOfWeek}|${p}`;
      const existing = occ.get(k) ?? [];
      for (const prev of existing) {
        if (!isApprovedParallelDistinctLecturerLab(prev, s)) {
          issues.push({
            code: 'CST1154_PARALLEL_LAB_FORBIDDEN',
            category: 'CONSTRAINT',
            message: `CST-1154 parallel LAB forbidden on Day ${s.dayOfWeek} P${p}: Sec ${prev.sectionNames.join('+')} (${prev.staffNames.join(', ')}) shares lecturer or section with Sec ${s.sectionNames.join('+')} (${s.staffNames.join(', ')})`,
            courseCode: 'CST-1154',
            semesterNo: s.semesterNo,
            dayOfWeek: s.dayOfWeek,
            periodNo: p,
          });
        }
      }
      existing.push(s);
      occ.set(k, existing);
    }
  }
  return issues;
}

/**
 * Phase 2.5 Elective Block Synchronization Validator:
 * Verifies that all alternatives in an active Elective Block share the EXACT same
 * scheduled time slots for each participating section.
 */
export function validateElectiveBlockSynchronization(
  sessions: readonly V2ScheduledSession[],
  electiveBlocks: readonly V2ElectiveBlock[],
): V2ValidationIssue[] {
  const issues: V2ValidationIssue[] = [];
  for (const block of electiveBlocks) {
    if (block.status !== 'active') continue;
    for (const secId of block.sectionIds) {
      const slotSigsByCourse = new Map<string, string[]>();
      for (const alt of block.alternatives) {
        const matching = sessions.filter(
          (s) =>
            s.courseId === alt.courseId &&
            s.semesterId === block.semesterId &&
            s.sectionIds.includes(secId) &&
            s.meetingType === block.meetingType,
        );
        const sigs = matching
          .map((m) => `D${m.dayOfWeek}:P${m.startPeriodNo}-P${m.endPeriodNo}`)
          .sort();
        slotSigsByCourse.set(alt.courseCode, sigs);
      }
      const entries = [...slotSigsByCourse.entries()];
      if (entries.length < 2) continue;
      const refSig = entries[0][1].join(',');
      for (let i = 1; i < entries.length; i++) {
        const curSig = entries[i][1].join(',');
        if (curSig !== refSig) {
          issues.push({
            code: 'ELECTIVE_BLOCK_SLOT_MISMATCH',
            category: 'CONSTRAINT',
            message: `Elective Block "${block.name}" (${secId}) alternatives do not share identical slots: ${entries[0][0]}=[${refSig}] vs ${entries[i][0]}=[${curSig}]`,
            courseCode: entries[i][0],
            semesterNo: block.semesterNo,
          });
        }
      }
    }
  }
  return issues;
}

/**
 * Validate all schedule-level hard constraints independently on a full V2 schedule list.
 */
export function validateScheduleHardConstraints(
  sessions: readonly V2ScheduledSession[],
  combinedClasses: readonly V2CombinedClass[],
  electiveBlocks: readonly V2ElectiveBlock[] = [],
  externalSessions: readonly V2ScheduledSession[] = [],
): V2ValidationIssue[] {
  const issues: V2ValidationIssue[] = [];
  const ccById = new Map(combinedClasses.map((c) => [c._id, c]));
  const ebById = new Map(electiveBlocks.filter((b) => b.status === 'active').map((b) => [b._id, b]));
  const ebByCourse = new Map<string, V2ElectiveBlock>();
  for (const b of ebById.values()) {
    for (const alt of b.alternatives) ebByCourse.set(`${b.semesterId}|${alt.courseId}`, b);
  }

  issues.push(...validateCst1154NoParallelLab(sessions));
  issues.push(...validateElectiveBlockSynchronization(sessions, electiveBlocks));

  // Pre-index global lecturer & room occupancy from OTHER semesters (externalSessions)
  const externalStaffOcc = new Map<string, V2ScheduledSession>();
  const externalRoomOcc = new Map<string, V2ScheduledSession>();
  for (const ext of externalSessions) {
    for (const p of periodRange(ext.startPeriodNo, ext.endPeriodNo)) {
      for (const stId of ext.staffIds) {
        const k = `${stId}|${ext.dayOfWeek}|${p}`;
        if (!externalStaffOcc.has(k)) externalStaffOcc.set(k, ext);
      }
      if (ext.roomId) {
        const rk = `${ext.roomId}|${ext.dayOfWeek}|${p}`;
        if (!externalRoomOcc.has(rk)) externalRoomOcc.set(rk, ext);
      }
    }
  }

  const sectionOcc = new Map<string, V2ScheduledSession>();
  const staffOcc = new Map<string, V2ScheduledSession>();
  const courseSemSlotOcc = new Map<string, V2ScheduledSession>();
  const unitDays = new Map<string, Set<number>>();

  for (const s of sessions) {
    const isResidual = s.activityKind === 'LMS' || s.activityKind === 'ASSIGNMENT';
    // 1. Consecutive periods & lunch break protection
    const dur = s.endPeriodNo - s.startPeriodNo + 1;
    if (
      s.dayOfWeek < 1 ||
      s.dayOfWeek > 5 ||
      s.startPeriodNo < 1 ||
      s.endPeriodNo > V2_PERIODS_PER_DAY ||
      s.endPeriodNo < s.startPeriodNo ||
      dur !== s.periodsPerSession
    ) {
      issues.push({
        code: 'INVALID_PERIOD_RANGE',
        category: 'CONSTRAINT',
        message: `${s.courseCode} has invalid period range D${s.dayOfWeek} P${s.startPeriodNo}-P${s.endPeriodNo}`,
        courseCode: s.courseCode,
        semesterNo: s.semesterNo,
        dayOfWeek: s.dayOfWeek,
        periodNo: s.startPeriodNo,
      });
    }
    if (
      crossesLunchBreak(s.startPeriodNo, s.endPeriodNo) &&
      !isLunchCrossingAllowed(s.meetingType, s.startPeriodNo, s.endPeriodNo)
    ) {
      issues.push({
        code: 'LUNCH_BREAK_CROSSED',
        category: 'CONSTRAINT',
        message: `${s.courseCode} (${s.meetingType}) crosses lunch break (P${s.startPeriodNo}-P${s.endPeriodNo})`,
        courseCode: s.courseCode,
        semesterNo: s.semesterNo,
        dayOfWeek: s.dayOfWeek,
        periodNo: s.startPeriodNo,
      });
    }

    // 2. Combined Class LECTURE-only check
    if (s.combinedClassId || s.sectionIds.length > 1) {
      if (s.meetingType !== 'LECTURE') {
        issues.push({
          code: 'COMBINED_NON_LECTURE_SESSION',
          category: 'COMBINED_CLASS',
          message: `${s.courseCode} (${s.meetingType}) cannot be scheduled as a Combined Class`,
          courseCode: s.courseCode,
          semesterNo: s.semesterNo,
          dayOfWeek: s.dayOfWeek,
          periodNo: s.startPeriodNo,
        });
      }
      if (s.combinedClassId) {
        const cc = ccById.get(s.combinedClassId);
        if (!cc) {
          issues.push({
            code: 'UNKNOWN_COMBINED_CLASS',
            category: 'COMBINED_CLASS',
            message: `${s.courseCode} references unknown combinedClassId ${s.combinedClassId}`,
            courseCode: s.courseCode,
          });
        } else {
          const expected = [...new Set(cc.sectionIds)].sort().join(',');
          const actual = [...new Set(s.sectionIds)].sort().join(',');
          if (expected !== actual || cc.courseId !== s.courseId || cc.semesterId !== s.semesterId) {
            issues.push({
              code: 'COMBINED_CLASS_MISMATCH',
              category: 'COMBINED_CLASS',
              message: `${s.courseCode} participating sections (${actual}) do not match Combined Class (${expected})`,
              courseCode: s.courseCode,
            });
          }
        }
      }
    }

    // 3. Same-day spread rule per (course, semester, sectionSet, meetingType) — academic courses only
    if (!isResidual) {
      const unitKey = `${s.courseId}|${s.semesterId}|${[...s.sectionIds].sort().join('+')}|${s.meetingType}`;
      const days = unitDays.get(unitKey) ?? new Set<number>();
      if (days.has(s.dayOfWeek)) {
        issues.push({
          code: 'SAME_DAY_REPEAT',
          category: 'CONSTRAINT',
          message: `${s.courseCode} (${s.meetingType}, ${s.sectionNames.join('+')}) has multiple sessions on Day ${s.dayOfWeek}`,
          courseCode: s.courseCode,
          semesterNo: s.semesterNo,
          dayOfWeek: s.dayOfWeek,
        });
      }
      days.add(s.dayOfWeek);
      unitDays.set(unitKey, days);
    }

    for (const p of periodRange(s.startPeriodNo, s.endPeriodNo)) {
      // 4. Section clash (allows co-scheduled alternatives of the SAME active Elective Block)
      for (const secId of s.sectionIds) {
        const secKey = `${s.semesterId}|${secId}|${s.dayOfWeek}|${p}`;
        const prev = sectionOcc.get(secKey);
        if (prev) {
          const prevEb = prev.electiveBlockId ?? ebByCourse.get(`${prev.semesterId}|${prev.courseId}`)?._id ?? null;
          const curEb = s.electiveBlockId ?? ebByCourse.get(`${s.semesterId}|${s.courseId}`)?._id ?? null;
          const sameElectiveBlock =
            Boolean(prevEb && curEb && prevEb === curEb && prev.courseId !== s.courseId);
          if (!sameElectiveBlock) {
            issues.push({
              code: 'SECTION_CLASH',
              category: 'CONSTRAINT',
              message: `Section clash in Sem ${s.semesterNo} (${secId}) on Day ${s.dayOfWeek} P${p}: ${prev.courseCode} (${prev.meetingType}) vs ${s.courseCode} (${s.meetingType})`,
              courseCode: s.courseCode,
              semesterNo: s.semesterNo,
              dayOfWeek: s.dayOfWeek,
              periodNo: p,
            });
          }
        } else {
          sectionOcc.set(secKey, s);
        }
      }

      // 5. Lecturer clash (intra-semester AND global cross-semester)
      for (const staffId of s.staffIds) {
        const stKey = `${staffId}|${s.dayOfWeek}|${p}`;
        const extPrev = externalStaffOcc.get(stKey);
        if (extPrev) {
          issues.push({
            code: 'GLOBAL_LECTURER_CLASH',
            category: 'CONSTRAINT',
            message: `Global cross-semester lecturer clash (${staffId}) on Day ${s.dayOfWeek} P${p}: Sem ${extPrev.semesterNo} ${extPrev.courseCode} vs Sem ${s.semesterNo} ${s.courseCode}`,
            courseCode: s.courseCode,
            semesterNo: s.semesterNo,
            dayOfWeek: s.dayOfWeek,
            periodNo: p,
          });
        }
        const prev = staffOcc.get(stKey);
        if (prev) {
          issues.push({
            code: 'LECTURER_CLASH',
            category: 'CONSTRAINT',
            message: `Lecturer clash (${staffId}) on Day ${s.dayOfWeek} P${p}: ${prev.courseCode} vs ${s.courseCode}`,
            courseCode: s.courseCode,
            semesterNo: s.semesterNo,
            dayOfWeek: s.dayOfWeek,
            periodNo: p,
          });
        } else {
          staffOcc.set(stKey, s);
        }
      }

      // 5b. Global cross-semester physical room clash
      if (s.roomId) {
        const extRoomPrev = externalRoomOcc.get(`${s.roomId}|${s.dayOfWeek}|${p}`);
        if (extRoomPrev) {
          issues.push({
            code: 'GLOBAL_ROOM_CLASH',
            category: 'ROOM',
            message: `Global cross-semester room clash (${s.roomNumber || s.roomId}) on Day ${s.dayOfWeek} P${p}: Sem ${extRoomPrev.semesterNo} ${extRoomPrev.courseCode} vs Sem ${s.semesterNo} ${s.courseCode}`,
            courseCode: s.courseCode,
            semesterNo: s.semesterNo,
            dayOfWeek: s.dayOfWeek,
            periodNo: p,
          });
        }
      }

      // 6. Same Course + Same Semester + Same Day + Same Period hard constraint (academic courses only)
      if (!isResidual) {
        const csKey = courseSemesterSlotKey(s.courseId, s.semesterId, s.dayOfWeek, p);
        const prevCs = courseSemSlotOcc.get(csKey);
        if (prevCs) {
          if (
            !isValidCombinedLectureException(prevCs, s, ccById) &&
            !isApprovedParallelDistinctLecturerLab(prevCs, s)
          ) {
            issues.push({
              code: 'SAME_COURSE_SEMESTER_PERIOD_CLASH',
              category: 'CONSTRAINT',
              message: `Same course ${s.courseCode} in Sem ${s.semesterNo} scheduled simultaneously on Day ${s.dayOfWeek} P${p} for non-combined sections (${prevCs.sectionNames.join('+')} vs ${s.sectionNames.join('+')})`,
              courseCode: s.courseCode,
              semesterNo: s.semesterNo,
              dayOfWeek: s.dayOfWeek,
              periodNo: p,
            });
          }
        } else {
          courseSemSlotOcc.set(csKey, s);
        }
      }
    }
  }

  return issues;
}
