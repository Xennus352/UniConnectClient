// ============================================================================
// lib/generation/read-scope.ts
//
// Attempt-scoped read helpers shared by schedule read paths.
//
// New generations have a current `generationAttemptId`; only rows from that
// exact attempt are visible. Legacy generations have no attempt id, so their
// rows (also without an attempt id) remain visible for backward compatibility.
// ============================================================================

import type { GenerationDoc } from './worker.ts';

export interface ReadableGeneration {
  _id: string;
  termId?: string | null;
  status?: string | null;
  generationAttemptId?: string | null;
  persistenceStatus?: string | null;
  /** Re-solve of a PUBLISHED timetable: the previous attempt that remains live
   *  for readers while the re-solve is running. */
  republishPreviousAttemptId?: string | null;
}

export function isLegacyGeneration(generation: ReadableGeneration): boolean {
  return !generation.generationAttemptId;
}

/** Filter selecting only the readable rows of one generation. */
export function scheduleFilterForGeneration(
  generation: ReadableGeneration,
): Record<string, unknown> {
  // An in-place re-solve of the published timetable keeps the previous attempt
  // live for readers until the atomic cutover at completion.
  if (
    generation.status === 'GENERATING' &&
    typeof generation.republishPreviousAttemptId === 'string' &&
    generation.republishPreviousAttemptId.length > 0
  ) {
    return {
      generationId: generation._id,
      generationAttemptId: generation.republishPreviousAttemptId,
    };
  }
  if (generation.generationAttemptId) {
    return {
      generationId: generation._id,
      generationAttemptId: generation.generationAttemptId,
    };
  }
  return {
    generationId: generation._id,
    $or: [{ generationAttemptId: null }, { generationAttemptId: { $exists: false } }],
  };
}

/**
 * OR-clauses for every readable generation in a term. Used by privileged reads
 * that historically returned all rows for a term; stale attempt rows from a
 * previous failed run are excluded.
 */
export function readableScheduleClauses(
  generations: ReadableGeneration[],
): Record<string, unknown>[] {
  return generations.map((generation) => scheduleFilterForGeneration(generation));
}

export function isActiveAttemptRow(
  row: { generationAttemptId?: string | null },
  generation: ReadableGeneration,
): boolean {
  if (generation.generationAttemptId) {
    return row.generationAttemptId === generation.generationAttemptId;
  }
  return row.generationAttemptId == null;
}

export function generationHasReadableRows(generation: ReadableGeneration): boolean {
  return (
    !!generation.generationAttemptId ||
    !!generation.republishPreviousAttemptId ||
    generation.status === 'COMPLETED' ||
    generation.status === 'PUBLISHED'
  );
}

export type { GenerationDoc };
