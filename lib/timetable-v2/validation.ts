import { validateCmrRecord } from './cmr-distribution';
import { validateCombinedClassRecord } from './combined-class';
import { validateScheduleHardConstraints } from './constraints';
import { validateV2RoomAssignments } from './room-allocation';
import { validateTeachingAssignmentInput } from './teaching-assignment';
import type {
  V2CombinedClass,
  V2CourseMeetingRequirement,
  V2ElectiveBlock,
  V2RoomRef,
  V2ScheduledSession,
  V2TeachingAssignment,
  V2ValidationIssue,
  V2ValidationReport,
} from './types';

export interface ValidateV2TimetableInput {
  cmrs: readonly V2CourseMeetingRequirement[];
  combinedClasses: readonly V2CombinedClass[];
  electiveBlocks?: readonly V2ElectiveBlock[];
  teachingAssignments: readonly V2TeachingAssignment[];
  sessions: readonly V2ScheduledSession[];
  rooms: readonly V2RoomRef[];
  /** Phase 2.6: Other semesters' active V2 sessions for global cross-semester lecturer & room validation. */
  externalSessions?: readonly V2ScheduledSession[];
}

/**
 * Independent final validation gate run BEFORE any V2 timetable is persisted.
 * Checks CMRs, Combined Classes, Teaching Assignments (including zero period
 * multiplication from multi-lecturer assignments), Hard Constraints, and Room Allocation.
 */
export function validateV2Timetable(input: ValidateV2TimetableInput): V2ValidationReport {
  const issues: V2ValidationIssue[] = [];

  for (const cmr of input.cmrs) {
    issues.push(...validateCmrRecord(cmr));
  }
  for (const cc of input.combinedClasses) {
    issues.push(...validateCombinedClassRecord(cc, input.rooms));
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

  issues.push(
    ...validateScheduleHardConstraints(
      input.sessions,
      input.combinedClasses,
      input.electiveBlocks ?? [],
      input.externalSessions ?? [],
    ),
  );
  issues.push(...validateV2RoomAssignments(input.sessions, input.externalSessions ?? []));

  // Verify exact weekly period preservation per (courseId, semesterId, sectionId, meetingType)
  // — guarantees multi-lecturer assignments NEVER multiply or duplicate CMR periods!
  // (Residual LMS/Assignment activities are excluded from academic CMR period sums.)
  const scheduledPeriodsByKey = new Map<string, number>();
  for (const s of input.sessions) {
    if (s.activityKind === 'LMS' || s.activityKind === 'ASSIGNMENT') continue;
    const dur = s.endPeriodNo - s.startPeriodNo + 1;
    for (const secId of s.sectionIds) {
      const k = `${s.courseId}|${s.semesterId}|${secId}|${s.meetingType}`;
      scheduledPeriodsByKey.set(k, (scheduledPeriodsByKey.get(k) ?? 0) + dur);
    }
  }

  for (const [key, actualPeriods] of scheduledPeriodsByKey.entries()) {
    const [courseId, semesterId, sectionId, meetingType] = key.split('|');
    const matchingCmr =
      input.cmrs.find(
        (c) =>
          c.courseId === courseId &&
          c.semesterId === semesterId &&
          c.sectionId === sectionId &&
          c.meetingType === meetingType,
      ) ??
      input.cmrs.find(
        (c) =>
          c.courseId === courseId &&
          c.semesterId === semesterId &&
          !c.sectionId &&
          c.meetingType === meetingType,
      );
    if (matchingCmr && actualPeriods !== matchingCmr.totalWeeklyPeriods) {
      issues.push({
        code: 'WEEKLY_PERIODS_MISMATCH',
        category: 'TEACHING_ASSIGNMENT',
        message: `${matchingCmr.courseCode} (${meetingType}, section ${sectionId}) scheduled ${actualPeriods}p but CMR requires ${matchingCmr.totalWeeklyPeriods}p`,
        courseCode: matchingCmr.courseCode,
        semesterNo: matchingCmr.semesterNo,
      });
    }
  }

  const uniqueRooms = new Set(input.sessions.map((s) => s.roomId).filter(Boolean));
  const totalPeriods = input.sessions.reduce(
    (sum, s) => sum + (s.endPeriodNo - s.startPeriodNo + 1),
    0,
  );

  return {
    ok: issues.length === 0,
    issues,
    summary: {
      totalSessions: input.sessions.length,
      totalPeriods,
      combinedLectureSessions: input.sessions.filter(
        (s) => s.meetingType === 'LECTURE' && (Boolean(s.combinedClassId) || s.sectionIds.length > 1),
      ).length,
      labSessions: input.sessions.filter((s) => s.meetingType === 'LAB').length,
      practicalSessions: input.sessions.filter((s) => s.meetingType === 'PRACTICAL').length,
      listeningSessions: input.sessions.filter((s) => s.meetingType === 'LISTENING').length,
      roomsUsed: uniqueRooms.size,
    },
  };
}
