// ============================================================================
// lib/generation/history-loader.ts
//
// PHASE 32 (P31-B5) — Batched comparable-history retrieval for novelty checks.
//
// Replaces the sequential N+1 `classSchedules.find(...)` loop in
// dispatcher-runtime.ts with chunked `$or` queries using the exact same
// `scheduleFilterForGeneration(g)` clauses so:
//   • Stale/abandoned attempt rows are still excluded at the DB level.
//   • Legacy generations without `generationAttemptId` are still matched.
//   • Zero comparable generations are dropped (no limit before dedup).
//   • Output snapshot is 100% identical to sequential retrieval.
// ============================================================================

import type { Db, Document } from 'mongodb';
import type { ComparablePlacement } from './diversity.ts';
import type { GenerationDoc } from './worker.ts';
import { scheduleFilterForGeneration } from './read-scope.ts';
import {
  buildComparableHistorySnapshot,
  type ComparableHistorySnapshot,
  type RawHistoryGeneration,
} from './novelty-gate.ts';

export const DEFAULT_HISTORY_BATCH_SIZE = 50;

export interface BatchedHistoryLoadParams {
  termId: string;
  excludeGenerationId: string;
  configFingerprint: string;
  inputFingerprint: string;
  expectedLegacyUniverse?: string | null;
  batchSize?: number;
  /** Optional instrumentation hook for query-count verification in tests. */
  onQuery?: (collection: 'generationSessions' | 'classSchedules', batchCount: number) => void;
}

export async function loadComparableHistoryBatched(
  db: Db,
  params: BatchedHistoryLoadParams,
): Promise<ComparableHistorySnapshot> {
  const batchSize = Math.max(1, Math.floor(params.batchSize ?? DEFAULT_HISTORY_BATCH_SIZE));

  params.onQuery?.('generationSessions', 1);
  const allGens = await db
    .collection<GenerationDoc & Document>('generationSessions')
    .find({
      termId: params.termId,
      _id: { $ne: params.excludeGenerationId },
      status: { $in: ['PUBLISHED', 'COMPLETED'] },
    })
    .toArray();

  const rowsByGenId = new Map<string, ComparablePlacement[]>();

  for (let i = 0; i < allGens.length; i += batchSize) {
    const chunk = allGens.slice(i, i + batchSize);
    const orClauses = chunk.map((g) => scheduleFilterForGeneration(g));
    params.onQuery?.('classSchedules', chunk.length);
    const batchRows = (await db
      .collection('classSchedules')
      .find(orClauses.length === 1 ? orClauses[0] : { $or: orClauses })
      .toArray()) as unknown as Array<ComparablePlacement & { generationId?: string }>;

    for (const row of batchRows) {
      const gId = row.generationId;
      if (!gId) continue;
      let list = rowsByGenId.get(gId);
      if (!list) {
        list = [];
        rowsByGenId.set(gId, list);
      }
      list.push(row);
    }
  }

  const rawEntries: RawHistoryGeneration[] = [];
  for (const g of allGens) {
    const rows = rowsByGenId.get(g._id);
    if (!rows || rows.length === 0) continue;
    rawEntries.push({
      generationId: g._id,
      status: g.status,
      finishedAt: g.finishedAt ?? g.createdAt ?? null,
      rows,
      configFingerprint: g.configFingerprint ?? null,
      inputFingerprint: g.inputFingerprint ?? null,
      termId: g.termId,
    });
  }

  return buildComparableHistorySnapshot({
    rawEntries,
    configFingerprint: params.configFingerprint,
    inputFingerprint: params.inputFingerprint,
    termId: params.termId,
    expectedLegacyUniverse: params.expectedLegacyUniverse,
  });
}
