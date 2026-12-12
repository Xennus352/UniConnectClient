// ============================================================================
// Safe persistence design for timetable generation.
//
// Core principle (port of Spring's deleteAll + saveAll inside a transaction,
// adapted for Mongo without guaranteed multi-document atomicity):
//
//   NEVER delete existing valid schedules before a replacement solves and
//   passes validation.
//
// Design:
//   1. Every generation claim receives a unique attemptId
//      (crypto.randomUUID), stored on the GenerationRow as
//      generationAttemptId.
//   2. All ClassSchedule rows written during the solve carry
//      generationAttemptId = attemptId. No existing rows are touched.
//   3. On solve success: promotion flips generation status PENDING→COMPLETED
//      via atomic findOneAndUpdate({ status: GENERATING }). The generation
//      document's generationAttemptId now points to the winning attempt.
//   4. Active-read rule: classSchedules are "active" for generation X when
//      generationId === X AND generationAttemptId === X's currentAttemptId.
//      Older attempts remain in the collection but are invisible to reads
//      that respect attempt scope.
//   5. On solve failure: generation status → FAILED; attempt-scoped rows stay
//      orphaned. A later regenerate creates a new attemptId and new rows.
//   6. Idempotent promotion: promoting an already-COMPLETED generation is a
//      no-op. Atomic findOneAndUpdate prevents double promotion by two workers.
//
// NO database imports in this module — pure types and validation only.
// ============================================================================

// ---------------------------------------------------------------------------
// Row shape (attempt-scoped ClassSchedule)
// ---------------------------------------------------------------------------

export interface AttemptScopedScheduleRow {
  _id: string;
  generationId: string;
  generationAttemptId: string; // links schedule to the owning claim/attempt
  teachingAssignmentId: string | null;
  teachingGroupId: string | null;
  dayOfWeek: number;
  startSlotId: string;
  endSlotId: string;
  startPeriodNo: number;
  endPeriodNo: number;
  scheduleStatus: 'PENDING' | 'CONFIRMED' | 'CANCELLED';
  scheduleType: 'COURSE' | 'LMS' | 'ASSIGNMENT' | 'BREAK';
  meetingType: 'LECTURE' | 'LAB' | 'PRACTICAL' | 'LISTENING' | null;
  createdAt: Date | string;
}

// ---------------------------------------------------------------------------
// Active-read rule
// ---------------------------------------------------------------------------

/** Returns true when the row is the active schedule for its generation. */
export function isActiveSchedule(
  row: AttemptScopedScheduleRow,
  currentAttemptId: string | null | undefined,
): boolean {
  if (!currentAttemptId) return false;
  return row.generationAttemptId === currentAttemptId;
}

/** Build the Mongo filter for active schedules of a generation. */
export function activeSchedulesFilter(
  generationId: string,
  currentAttemptId: string | null | undefined,
): Record<string, unknown> {
  if (!currentAttemptId) return { _id: null }; // match nothing
  return { generationId, generationAttemptId: currentAttemptId };
}

/** Validate that an attempt-scoped write carries both required IDs. */
export function validateAttemptWrite(w: {
  generationId: string;
  generationAttemptId: string;
}): string | null {
  if (!w.generationId) return 'generationId is required';
  if (!w.generationAttemptId) return 'generationAttemptId is required';
  return null;
}

// ---------------------------------------------------------------------------
// Attempt lifecycle helpers (pure)
// ---------------------------------------------------------------------------

export interface AttemptLifecycle {
  attemptId: string;
  generationId: string;
  startedAt: Date;
}

/** Create a new attempt identity for a generation claim. */
export function newAttempt(generationId: string): AttemptLifecycle {
  return {
    attemptId: crypto.randomUUID(),
    generationId,
    startedAt: new Date(),
  };
}

// ---------------------------------------------------------------------------
// Safety: reject destructive patterns
// ---------------------------------------------------------------------------

/** Patterns that must NEVER be used in generation persistence. */
export const FORBIDDEN_PATTERNS = [
  'deleteMany({ generationId }) before solve validation',
  'deleteMany({ generationId, status: "PENDING" }) without attempt scope',
  'dropCollection on generationSessions or classSchedules',
  'insertMany without generationAttemptId',
] as const;

export function assertNotForbidden(pattern: string): void {
  for (const forbidden of FORBIDDEN_PATTERNS) {
    if (pattern.includes(forbidden)) {
      throw new Error(`Forbidden persistence pattern: ${forbidden}`);
    }
  }
}
