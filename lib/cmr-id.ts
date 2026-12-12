// Deterministic course-meeting-requirement ids, shared with the migration
// framework's `cmrId(code, type, ordinal)` convention.
//
// `cmr-<courseCode>-<meetingType>` is the first record; subsequent rows of the
// same type receive `-2`, `-3`, ... using the first unused suffix.

const courseWriteQueues = new Map<string, Promise<void>>();

/**
 * Serializes work for a single course in this Node process. It does not span
 * multiple processes and is therefore paired with the duplicate-key retry above
 * rather than relied on as the only defense.
 */
export async function serialiseCourseWrites<T>(
  courseId: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = courseWriteQueues.get(courseId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  courseWriteQueues.set(courseId, gate);
  await previous;
  try {
    return await work();
  } finally {
    release();
  }
}

export type MeetingTypeName = string;

export function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 11000
  );
}


export function nextCmrId(
  usedIds: Iterable<string>,
  courseCode: string,
  meetingType: MeetingTypeName,
): string {
  const used = new Set(usedIds);
  const base = `cmr-${courseCode}-${meetingType}`;
  if (!used.has(base)) return base;

  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}
