// ============================================================================
// lib/generation/swap-service.ts
//
// Atomic MOVE / block SWAP / cell SWAP for the generation workspace.
// Backs POST /api/generations/[id]/swap and /swap-cell. Mirrors the Java
// reference semantics (ClassScheduleService.swap / swapCell) on the Next.js
// data model (attempt-fenced rows, persisted period numbers, manualMutationFence).
//
// Semantics:
//   • MOVE — no qualifying partner at the target cell. Full validation
//     pipeline (lecturer, RULE 13, same-course-per-day, elective co-location,
//     section overlap, special-block vs COURSE). Nothing is forceable.
//   • SWAP — same-span partner exchanges cells. Lecturer conflicts are HARD
//     and never forceable (Java validateLecturerConflicts). Special-block vs
//     COURSE overlap is SOFT/forceable. Refusal never writes.
//   • SWAP_CELL — sessions decompose around the single grabbed cell
//     (before / exchanged / after parts, new ids, parents deleted last).
//     Lecturer conflicts are SOFT/forceable; geometry/eligibility is HARD.
//   • Every mutation runs inside the EDIT mutation lease and re-validates at
//     write time. An audit record is written inside the same fence; a failed
//     audit rolls the mutation back — never a silent unaudited success.
//   • Rollback restores every row written or deleted by this lease.
// ============================================================================

import type { Collection, Db, Document } from 'mongodb';
import { withGenerationMutation } from './mutation-lease.ts';
import { scheduleFilterForGeneration } from './read-scope.ts';
import {
  validateMove,
  validateBlockSwap,
  findCellSwapConflicts,
  hardConflicts,
  type RowLike,
  type ScheduleConflict,
} from './schedule-validation.ts';
import { writeScheduleAudit, tryWriteScheduleAudit, type AuditOperation } from './schedule-audit.ts';
import { reserveMutation, finalizeMutation, type ReserveOutcome } from './idempotency.ts';

export type SwapMode = 'swap' | 'cell';

export interface SwapClassScheduleRow extends RowLike {
  _id: string;
  generationId: string;
  generationAttemptId?: string | null;
  manualMutationFence?: number | null;
  updatedAt?: Date | string | null;
}

export interface SwapSlotTimes {
  get(slotId: string): { periodNo: number; startTime: string; endTime: string } | undefined;
  forEach?(cb: (slot: { periodNo: number; startTime: string; endTime: string }, id: string) => void): void;
}

export interface ActorContext {
  actorUserId: string;
  actorName?: string | null;
  actorRole: string;
  correlationId?: string | null;
}

// See docs phase 4 idempotency for the contract.
export interface SwapParams {
  db: Db;
  generationId: string;
  scheduleId: string;
  targetDay: number;
  targetPeriod: number;
  /** Cell mode: the grabbed cell (defaults to the row's first period). */
  sourceDay?: number | null;
  sourcePeriod?: number | null;
  targetScheduleId?: string | null;
  force: boolean;
  forceReason?: string | null;
  /** 'swap' (block) or 'cell' (single-cell). Defaults to 'swap'. */
  mode?: SwapMode;
  slots: SwapSlotTimes;
  actor: ActorContext;
  /** Client-supplied idempotency key; absent/empty = fresh attempt (no dedupe). */
  idempotencyKey?: string | null;
}

export interface ScheduleConflictMessage {
  code: string;
  severity: 'HARD' | 'SOFT';
  message: string;
  scheduleIds: string[];
  forceable: boolean;
}

export type SwapResult =
  | { ok: true; swapped: boolean; rows: SwapClassScheduleRow[] }
  | { ok: false; reason: 'not_found' | 'invalid_state' | 'invalid_position' | 'conflict' | 'locked' | 'fence_lost' | 'audit' | 'idempotency_key_reused' | 'idempotency_inflight'; conflicts: ScheduleConflictMessage[] };

interface GenerationDocLike {
  _id: string;
  termId?: string | null;
  status: string;
  generationAttemptId?: string | null;
  republishPreviousAttemptId?: string | null;
}

const MAX_P6 = 6;
const DAY_MIN = 1;
const DAY_MAX = 5;
const CANCELLED = new Set(['CANCELLED']);
const isRowActive = (r: RowLike) => !CANCELLED.has(String(r.scheduleStatus ?? 'PENDING'));
const periodRange = (r: RowLike, slots: SwapSlotTimes): [number, number] => {
  const start = r.startPeriodNo ?? slots.get((r as { startSlotId?: string }).startSlotId ?? '')?.periodNo ?? 0;
  const end = r.endPeriodNo ?? slots.get((r as { endSlotId?: string }).endSlotId ?? '')?.periodNo ?? start;
  return [start, end];
};
const sectionKey = (r: RowLike): string =>
  [...new Set((r.sections && r.sections.length ? r.sections : r.sectionIds && r.sectionIds.length ? r.sectionIds : r.sectionName ? [r.sectionName] : []).map(String).filter(Boolean))].sort().join('+') || '';
const toMessage = (c: ScheduleConflict): ScheduleConflictMessage => ({
  code: c.code,
  severity: c.severity,
  message: c.message,
  scheduleIds: c.scheduleIds,
  forceable: c.forceable,
});

export async function swapSchedules(params: SwapParams): Promise<SwapResult> {
  const { db, generationId, scheduleId, targetDay, targetPeriod, force, forceReason, actor, slots } = params;
  let mode: SwapMode = params.mode ?? 'swap';
  const operation: AuditOperation = mode === 'cell' ? 'SWAP_CELL' : 'SWAP';
  void operation; // diagnostics only — the authoritative operation is computed inside the fence
  const forceOverride = force === true;

  if (forceOverride && !(typeof forceReason === 'string' && forceReason.trim().length > 0)) {
    return { ok: false, reason: 'conflict', conflicts: [{ code: 'FORCE_REASON_REQUIRED', severity: 'HARD', message: 'A force override requires a written reason', scheduleIds: [scheduleId], forceable: false }] };
  }
  if (
    !Number.isInteger(targetDay) ||
    !Number.isInteger(targetPeriod) ||
    targetDay < DAY_MIN ||
    targetDay > DAY_MAX ||
    targetPeriod < 1 ||
    targetPeriod > MAX_P6
  ) {
    return { ok: false, reason: 'invalid_position', conflicts: [{ code: 'INVALID_POSITION', severity: 'HARD', message: `Schedules must stay Monday–Friday P1–P${MAX_P6}`, scheduleIds: [scheduleId], forceable: false }] };
  }

  const generations = db.collection<GenerationDocLike & Document>('generationSessions');
  const generation = await generations.findOne({ _id: generationId });
  if (!generation) return { ok: false, reason: 'not_found', conflicts: [{ code: 'NOT_FOUND', severity: 'HARD', message: 'Generation not found', scheduleIds: [scheduleId], forceable: false }] };
  if (generation.status !== 'COMPLETED' && generation.status !== 'PUBLISHED') {
    return { ok: false, reason: 'invalid_state', conflicts: [{ code: 'INVALID_STATE', severity: 'HARD', message: `Schedules can only be rearranged on a COMPLETED draft or the published timetable (current status: ${generation.status})`, scheduleIds: [scheduleId], forceable: false }] };
  }

  const attemptFilter = scheduleFilterForGeneration(generation);
  const preRow = await db
    .collection<SwapClassScheduleRow & Document>('classSchedules')
    .findOne({ ...attemptFilter, _id: scheduleId } as never, { projection: { _id: 1 } });
  if (!preRow) {
    return { ok: false, reason: 'not_found', conflicts: [{ code: 'NOT_FOUND', severity: 'HARD', message: 'Schedule not found (it may belong to a stale generation attempt)', scheduleIds: [scheduleId], forceable: false }] };
  }

  // ---- Idempotency reservation (before any row/lease work) -----------------
  // Same (actor, generation, operation, key) + same payload => replay the stored
  // outcome; different payload => refuse; inflight => refuse with a hint.
  const idemPayload = {
    mode,
    scheduleId,
    targetDay,
    targetPeriod,
    targetScheduleId: params.targetScheduleId ?? null,
    force,
    forceReason: forceReason ?? null,
    sourceDay: params.sourceDay ?? null,
    sourcePeriod: params.sourcePeriod ?? null,
  } as Record<string, unknown>;
  const reservation: ReserveOutcome = await reserveMutation({
    db,
    actorUserId: actor.actorUserId,
    generationId,
    operation,
    key: params.idempotencyKey,
    payload: idemPayload,
  });
  if (reservation.kind === 'replay') return reservation.value as SwapResult;
  if (reservation.kind === 'key_reused') {
    return {
      ok: false,
      reason: 'idempotency_key_reused',
      conflicts: [{ code: 'IDEMPOTENCY_KEY_REUSED', severity: 'HARD', message: 'This idempotency key was already used with a different request', scheduleIds: [scheduleId], forceable: false }],
    };
  }
  if (reservation.kind === 'inflight') {
    return {
      ok: false,
      reason: 'idempotency_inflight',
      conflicts: [{ code: 'IDEMPOTENCY_INFLIGHT', severity: 'HARD', message: 'The same request is already in flight', scheduleIds: [scheduleId], forceable: false }],
    };
  }

  const periodToSlot = new Map<number, string>();
  slots.forEach?.((slot, slotId) => {
    if (typeof slot?.periodNo === 'number' && slotId) periodToSlot.set(slot.periodNo, slotId);
  });

  // Idempotency finalize — only for paths that ran after the reservation.
  // Each return site is annotated earlier in the file; this helper is called
  // exactly once per executed mutation.
  const finalizeKey = (value: SwapResult, outcome: 'completed' | 'failed', reason?: string | null) =>
    finalizeMutation(
      { db, actorUserId: actor.actorUserId, generationId, operation, key: params.idempotencyKey },
      { outcome, result: value, reason: reason ?? null },
    ).catch(() => undefined);

  const rollback: Array<() => Promise<void>> = [];
  let atomic;
  try {
    atomic = await withGenerationMutation(
    db,
    { generationId, kind: 'EDIT', reentrantOwner: actor.actorUserId },
    async (lease) => {
      const schedules = db.collection<SwapClassScheduleRow & Document>('classSchedules');
      const rows = await schedules
        .find({ ...attemptFilter, scheduleStatus: { $ne: 'CANCELLED' } } as never)
        .toArray();
      const row = rows.find((r) => r._id === scheduleId);
      if (!row) return { kind: 'stale' as const };

      // Resolve elective flags (isRequired by courseCode).
      const courseCodes = [...new Set(rows.map((r) => r.courseCode).filter((c): c is string => !!c))];
      const isRequired = new Map<string, boolean>();
      if (courseCodes.length) {
        const courses = await db
          .collection<Document>('courses')
          .find({ courseCode: { $in: courseCodes } }, { projection: { courseCode: 1, isRequired: 1 } })
          .toArray();
        for (const c of courses) isRequired.set(String(c.courseCode), c.isRequired !== false);
      }

      const [rowStart, rowEnd] = periodRange(row as RowLike, slots);
      if (rowStart == null || rowEnd == null || rowEnd < rowStart) {
        return { kind: 'partial_overlap' as const, message: 'This session has no resolvable period range' };
      }
      const sourceDay = row.dayOfWeek;

      const placed = (r: RowLike, day: number, start: number, end: number): RowLike => ({
        ...r,
        dayOfWeek: day,
        startPeriodNo: start,
        endPeriodNo: end,
        startSlotId: periodToSlot.get(start) ?? (r as { startSlotId?: string }).startSlotId ?? '',
        endSlotId: periodToSlot.get(end) ?? (r as { endSlotId?: string }).endSlotId ?? '',
      });

      // Stale-base precondition: the client pins the cell it dragged from. In
      // move mode that must be the row's first period; in cell mode any period
      // inside the span is valid (the grabbed cell), but the day must match.
      if (params.sourceDay != null && row.dayOfWeek !== params.sourceDay) {
        return { kind: 'stale_base' as const };
      }
      if (params.sourcePeriod != null && mode !== 'cell' && rowStart !== params.sourcePeriod) {
        return { kind: 'stale_base' as const };
      }

      // Cell mode: the grabbed cell defaults to the row's first period.
      const srcCell = mode === 'cell' && params.sourcePeriod != null ? params.sourcePeriod : rowStart;
      if (mode === 'cell' && (!Number.isInteger(srcCell) || srcCell == null || srcCell < rowStart || srcCell > rowEnd)) {
        return { kind: 'invalid_position' as const, message: 'The grabbed cell does not belong to this schedule' };
      }
      // Java behaviour: dropping the grabbed cell onto itself is a pure no-op.
      if (mode === 'cell' && targetDay === sourceDay && targetPeriod === srcCell) {
        return { kind: 'noop' as const, row: row as SwapClassScheduleRow };
      }

      const newStart = targetPeriod;
      let newEnd = newStart + (mode === 'cell' ? 0 : rowEnd - rowStart);
      if (newEnd > MAX_P6) {
        return { kind: 'invalid_position' as const, message: `A ${rowEnd - rowStart + 1}-period session cannot start at P${newStart} — it would cross P${MAX_P6}` };
      }
      if (!periodToSlot.get(newStart) || !periodToSlot.get(newEnd)) {
        return { kind: 'invalid_position' as const, message: 'Time slot mapping for those periods is missing' };
      }

      let candidate = placed(row as RowLike, targetDay, newStart, newEnd);
      const activeRows = rows.filter(isRowActive);
      const others = activeRows.filter((r) => r._id !== row._id);

      // Java `swapCell` falls back to the plain block `swap()` when the drop
      // cell holds no qualified partner (empty cell, or a course/special the
      // single-cell rules reject): the WHOLE session teleports with its span
      // preserved and full MOVE/SWAP validation applies. Flip to block semantics
      // now — before any mode-sensitive math below runs. A pinned target id is
      // handled on the pinned branch instead (it must cover the cell).
      if (mode === 'cell' && params.targetScheduleId == null) {
        const cellCovering = others.filter((r) => {
          const [s, e] = periodRange(r, slots);
          return r.dayOfWeek === targetDay && s <= targetPeriod && e >= targetPeriod && r._id !== row._id;
        });
        if (!resolveCellPartner(cellCovering as RowLike[], row as RowLike)) {
          mode = 'swap';
          newEnd = newStart + (rowEnd - rowStart);
          if (newEnd > MAX_P6) {
            return { kind: 'invalid_position' as const, message: `A ${rowEnd - rowStart + 1}-period session cannot start at P${newStart} — it would cross P${MAX_P6}` };
          }
          if (!periodToSlot.get(newStart) || !periodToSlot.get(newEnd)) {
            return { kind: 'invalid_position' as const, message: 'Time slot mapping for those periods is missing' };
          }
          candidate = placed(row as RowLike, targetDay, newStart, newEnd);
        }
      }

      const coveringTarget = others.filter((r) => {
        const [s, e] = periodRange(r, slots);
        return r.dayOfWeek === targetDay && s <= newEnd && e >= newStart;
      });

      // Partner: pinned (validated), else automatic (Java ordering per mode).
      let partner: (SwapClassScheduleRow & Document) | null = null;
      if (params.targetScheduleId) {
        const pinned = coveringTarget.find((r) => r._id === params.targetScheduleId) ?? null;
        if (!pinned) {
          return { kind: 'partial_overlap' as const, message: 'Swap partner no longer occupies the drop cell' };
        }
        if (mode !== 'cell') {
          // Block mode (Java swap()): the pin must start exactly on the drop cell.
          const pinStart = periodRange(pinned, slots)[0];
          if (pinStart !== newStart) {
            return { kind: 'partial_overlap' as const, message: 'Swap partner no longer occupies the drop cell' };
          }
        }
        // Cell mode (Java swapCell()): covering the drop cell is enough — the
        // pinned row may span any cells (step (b) of the partner resolution).
        partner = pinned;
      } else if (mode === 'cell') {
        partner = resolveCellPartner(coveringTarget as RowLike[], row as RowLike) as SwapClassScheduleRow & Document | null;
      } else {
        // Block mode partner: same-semester row STARTING on the drop cell —
        // span is not part of the qualification (Java swap()).
        partner =
          (coveringTarget.find((t) => {
            const [ts] = periodRange(t, slots);
            return ts === newStart && (t.semesterNo == null || row.semesterNo == null || t.semesterNo === row.semesterNo);
          }) as SwapClassScheduleRow & Document | undefined) ?? null;
      }

      if (partner && mode !== 'cell') {
        // Java block swap: the partner (not the dragged row) dictates the
        // second span — partnerSpan = pEnd - pStart, targetNewEnd = sourceStart + partnerSpan.
        const [pStart, pEnd] = periodRange(partner as RowLike, slots);
        const pSpan = pEnd - pStart;
        const pNewEnd = rowStart + pSpan;
        if (pNewEnd > MAX_P6 || !periodToSlot.get(pNewEnd)) {
          return { kind: 'invalid_position' as const, message: 'That swap would overflow the timetable' };
        }
      }

      const operationName: AuditOperation = mode === 'cell' ? 'SWAP_CELL' : partner ? 'SWAP' : 'MOVE';
      const attemptId = generation.generationAttemptId ?? null;
      const termId = generation.termId ?? null;

      // Mandatory success audit inside the fence: failure fails the mutation.
      const auditSuccess = async (after: unknown, affectedScheduleIds: string[], beforeOverride?: unknown) => {
        try {
          await writeScheduleAudit(db, {
            generationId,
            termId,
            generationAttemptId: attemptId,
            actorUserId: actor.actorUserId,
            actorName: actor.actorName ?? null,
            actorRole: actor.actorRole,
            operation: operationName,
            affectedScheduleIds,
            before: beforeOverride ?? beforeRows,
            after,
            force: forceOverride,
            forceReason: forceReason ?? null,
            outcome: 'SUCCESS',
            correlationId: actor.correlationId ?? null,
          });
        } catch (err) {
          throw new Error(`audit_failed:${err instanceof Error ? err.message : String(err)}`);
        }
      };

      // ---- Conflicts --------------------------------------------------------
      const staying = others.filter((r) => !partner || r._id !== partner._id);
      const movedIds = new Set<string>([row._id, ...(partner ? [partner._id] : [])]);
      let conflicts: ScheduleConflict[] = [];
      if (mode === 'cell') {
        // Java collectCellSwapConflicts: ALL six replacement parts (source &
        // partner, in Java placement order) are checked against the whole
        // generation's staff-keyed occupancy; each placed part becomes occupancy
        // for the next. Lecturer clashes are SOFT/forceable — nothing else is.
        const pStart = partner ? (partner.startPeriodNo ?? newStart) : newStart;
        const pEnd = partner ? (partner.endPeriodNo ?? newStart) : newStart;
        const parts: RowLike[] = [
          ...(rowStart <= srcCell - 1 ? [placed(row as RowLike, sourceDay, rowStart, srcCell - 1)] : []),
          ...(srcCell + 1 <= rowEnd ? [placed(row as RowLike, sourceDay, srcCell + 1, rowEnd)] : []),
          placed(row as RowLike, targetDay, newStart, newStart), // source exchanged piece
          ...(partner
            ? [
                ...(pStart <= newStart - 1 ? [placed(partner as RowLike, targetDay, pStart, newStart - 1)] : []),
                ...(newStart + 1 <= pEnd ? [placed(partner as RowLike, targetDay, newStart + 1, pEnd)] : []),
                placed(partner as RowLike, sourceDay, srcCell, srcCell), // partner exchanged piece
              ]
            : []),
        ];
        conflicts = findCellSwapConflicts(parts, staying as RowLike[], movedIds);
      } else if (partner) {
        const [pStart, pEnd] = periodRange(partner as RowLike, slots);
        conflicts = validateBlockSwap(candidate, placed(partner as RowLike, sourceDay, rowStart, rowStart + (pEnd - pStart)), staying as RowLike[]);
      } else {
        conflicts = validateMove(candidate, staying as RowLike[], isRequired);
      }
      const hard = hardConflicts(conflicts);
      const soft = conflicts.filter((c) => c.severity === 'SOFT');
      if (hard.length > 0 || (soft.length > 0 && !forceOverride)) {
        return { kind: 'conflict' as const, conflicts, operation: operationName };
      }

      if (!(await lease.assertOwned())) throw new Error('generation_mutation_fence_lost');
      const fence = lease.fence;
      const beforeRows = rows.filter((r) => r._id === row._id || (partner != null && r._id === partner._id)) as RowLike[];
      const withFence = <T extends SwapClassScheduleRow & RowLike>(r: T): T => ({ ...r, manualMutationFence: fence });

      // ---- Writes -----------------------------------------------------------
      if (mode === 'cell') {
        const created = await decomposeCellExchange({
          schedules, row, partner, sourceDay, rowStart, rowEnd, srcCell, newStart, targetDay, periodToSlot, fence, attemptId,
          termId: (row as { termId?: string | null }).termId ?? null,
        });
        // Rollback path for decomposition: parents are deleted only after parts are written.
        rollback.push(async () => {
          const ids = created.map((c) => c._id);
          await schedules.deleteMany({ _id: { $in: ids } } as never);
          await schedules.insertMany((beforeRows ?? []) as never[]).catch(() => undefined);
        });
        // Java relocateDisplacedSpecials: leftover pinned specials stacked on the
        // placed special parts are collapsed into the exchange's partner cell so a
        // cell never shows two pins. Rolls back with the same fence on failure.
        const createdIds = new Set(created.map((c) => String(c._id)));
        const relocated = await relocateDisplacedSpecials({
          schedules,
          generationId,
          candidates: rows as Array<SwapClassScheduleRow & Document>,
          row: row as SwapClassScheduleRow,
          partner,
          sourceDay,
          srcCell,
          targetDay,
          newStart,
          rowStart,
          rowEnd,
          periodToSlot,
          fence,
          attemptId,
          createdIds,
          rollback,
        });
        const affectedIds = [row._id, ...(partner ? [partner._id] : []), ...relocated.map((r) => String(r.before._id))];
        await auditSuccess(
          [...created, ...relocated.map((r) => r.after)],
          affectedIds,
          [...(beforeRows ?? []), ...relocated.map((r) => r.before)],
        );
        return { kind: 'cell' as const, created: [...created, ...relocated.map((r) => r.after)], deleted: [row._id, ...(partner ? [partner._id] : [])], beforeRows, operation: operationName, termId, attemptId };
      }

      const updateRow = async (before: RowLike & { _id?: string }, next: SwapClassScheduleRow & RowLike) => {
        await schedules.updateOne(
          { _id: before._id, generationId },
          {
            $set: {
              dayOfWeek: next.dayOfWeek,
              startSlotId: next.startSlotId ?? '',
              endSlotId: next.endSlotId ?? '',
              startPeriodNo: next.startPeriodNo,
              endPeriodNo: next.endPeriodNo,
              manualMutationFence: fence,
              updatedAt: new Date(),
              generationAttemptId: attemptId,
            },
          } as never,
        );
        const fenceSnapshot = fence;
        const beforeSnapshot = before;
        rollback.push(async () => {
          await schedules.updateOne(
            { _id: beforeSnapshot._id, generationId, manualMutationFence: fenceSnapshot } as never,
            {
              $set: {
                dayOfWeek: beforeSnapshot.dayOfWeek,
                startSlotId: beforeSnapshot.startSlotId ?? '',
                endSlotId: beforeSnapshot.endSlotId ?? '',
                startPeriodNo: beforeSnapshot.startPeriodNo,
                endPeriodNo: beforeSnapshot.endPeriodNo,
                updatedAt: new Date(0),
              },
              $unset: { manualMutationFence: '' },
            } as never,
          );
        });
      };

      const moved: Array<{ before: RowLike & { _id: string }; after: SwapClassScheduleRow & RowLike }> = [];
      await updateRow(row as SwapClassScheduleRow & RowLike, candidate as unknown as SwapClassScheduleRow & RowLike);
      moved.push({ before: row as unknown as RowLike & { _id: string }, after: withFence(candidate as unknown as SwapClassScheduleRow & RowLike) });
      if (partner) {
        const [pStart, pEnd] = periodRange(partner as RowLike, slots);
        const pSpan = pEnd - pStart;
        const partnerAfter = placed(partner as RowLike, sourceDay, rowStart, rowStart + pSpan);
        await updateRow(partner as SwapClassScheduleRow & RowLike, partnerAfter as unknown as SwapClassScheduleRow & RowLike);
        moved.push({ before: partner as unknown as RowLike & { _id: string }, after: withFence(partnerAfter as unknown as SwapClassScheduleRow & RowLike) });
      }
      await auditSuccess(moved.map((m) => m.after), moved.map((m) => m.before._id));
      return { kind: 'ok' as const, moved, beforeRows, attemptId, termId, operation: operationName };
    },
    async () => {
      for (const undo of rollback.reverse()) await undo().catch(() => undefined);
    },
  );
  } catch (err) {
    // Errors thrown from inside the fence (e.g. audit_failed:) have already
    // had their compensation applied. Finalize the idempotency key so a retry
    // replays the same terminal outcome instead of re-executing.
    const message = err instanceof Error ? err.message : String(err);
    const isAudit = err instanceof Error && err.message.startsWith('audit_failed:');
    if (!isAudit) {
      await finalizeKey(
        {
          ok: false,
          reason: 'audit',
          conflicts: [{ code: 'INTERNAL_ERROR', severity: 'HARD', message: 'The timetable change failed and was rolled back', scheduleIds: [scheduleId], forceable: false }],
        },
        'failed',
        'error',
      );
      throw err;
    }
    const response = { ok: false as const, reason: 'audit' as const, conflicts: [{ code: 'AUDIT_WRITE_FAILED', severity: 'HARD' as const, message: `The change was rolled back because the audit log could not be written (${message.slice('audit_failed:'.length)})`, scheduleIds: [scheduleId], forceable: false as const }] };
    await finalizeKey(response, 'failed', 'audit');
    return response;
  }

  if (!atomic.ok) {
    const locked = atomic.reason === 'locked' || atomic.reason === 'fence_lost';
    await tryWriteScheduleAudit(db, {
      generationId, actorUserId: actor.actorUserId, actorRole: actor.actorRole, actorName: actor.actorName ?? null,
      operation, affectedScheduleIds: [scheduleId], before: null, after: null,
      force: forceOverride, forceReason: forceReason ?? null, outcome: 'FAILED',
      failureReason: locked ? 'locked' : 'fence_lost', termId: null, generationAttemptId: null,
      correlationId: actor.correlationId ?? null,
    });
    const response = { ok: false as const, reason: locked ? 'locked' as const : 'fence_lost' as const, conflicts: [{ code: locked ? 'LOCKED' : 'FENCE_LOST', severity: 'HARD' as const, message: locked ? 'The timetable is being changed by another operation — retry in a moment' : 'The swap lost its consistency fence and was rolled back — retry', scheduleIds: [scheduleId], forceable: false as const }] };
    await finalizeKey(response, 'failed', response.reason);
    return response;
  }

  const value = atomic.value;
  if (value.kind === 'noop') {
    const response = { ok: true as const, swapped: false, rows: [value.row as SwapClassScheduleRow] };
    await finalizeKey(response, 'completed', 'noop');
    return response;
  }
  if (value.kind === 'stale') {
    const response = { ok: false as const, reason: 'not_found' as const, conflicts: [{ code: 'STALE_ATTEMPT', severity: 'HARD' as const, message: 'This schedule is no longer editable (it belongs to a stale generation attempt)', scheduleIds: [scheduleId], forceable: false as const }] };
    await finalizeKey(response, 'failed', 'stale');
    return response;
  }
  if (value.kind === 'partial_overlap') {
    const response = { ok: false as const, reason: 'invalid_position' as const, conflicts: [{ code: 'PARTIAL_OVERLAP', severity: 'HARD' as const, message: value.message ?? 'Swap partner no longer occupies the drop cell', scheduleIds: [scheduleId], forceable: false as const }] };
    await finalizeKey(response, 'failed', 'partial_overlap');
    return response;
  }
  if (value.kind === 'invalid_position') {
    const response = { ok: false as const, reason: 'invalid_position' as const, conflicts: [{ code: 'INVALID_POSITION', severity: 'HARD' as const, message: value.message ?? 'Invalid target position', scheduleIds: [scheduleId], forceable: false as const }] };
    await finalizeKey(response, 'failed', 'invalid_position');
    return response;
  }
  if (value.kind === 'stale_base') {
    const response = { ok: false as const, reason: 'invalid_state' as const, conflicts: [{ code: 'STALE_BASE', severity: 'HARD' as const, message: 'This schedule moved while you were dragging — refresh the grid', scheduleIds: [scheduleId], forceable: false as const }] };
    await finalizeKey(response, 'failed', 'stale_base');
    return response;
  }
  if (value.kind === 'conflict') {
    const messages = value.conflicts.map(toMessage);
    const hasHard = value.conflicts.some((c) => c.severity === 'HARD');
    const response = { ok: false as const, reason: (hasHard ? 'invalid_state' : 'conflict') as 'invalid_state' | 'conflict', conflicts: messages };
    await finalizeKey(response, 'failed', hasHard ? 'invalid_state' : 'conflict');
    return response;
  }

  const isCell = value.kind === 'cell';
  const movedRows = !isCell && 'moved' in value ? value.moved ?? [] : [];
  const outRows = (isCell && 'created' in value ? value.created : movedRows.map((m) => m.after)) as SwapClassScheduleRow[];
  const successResponse = { ok: true as const, swapped: isCell ? value.deleted.length > 1 : movedRows.length > 1, rows: outRows };
  await finalizeKey(successResponse, 'completed');
  return successResponse;
}

/**
 * Java `relocateDisplacedSpecials`: at most one pinned special per cell.
 * For every non-COURSE replacement part placed by a cell swap, any OTHER
 * section-less special still covering the part's start period is collapsed to a
 * single period and re-placed on the partner cell of the exchange (the cell
 * the swapped class came from — where the other swap-created parts do not
 * belong). Swap-created parts and the two swapped parents are excluded, as in
 * Java. Each relocated row is fence-written and rolled back on failure by the
 * caller's compensation, and is included in the audit affected set.
 */
async function relocateDisplacedSpecials(args: {
  schedules: Collection<SwapClassScheduleRow & Document>;
  generationId: string;
  candidates: Array<SwapClassScheduleRow & Document>;
  row: SwapClassScheduleRow;
  partner: SwapClassScheduleRow | null;
  sourceDay: number;
  srcCell: number;
  targetDay: number;
  newStart: number;
  rowStart: number;
  rowEnd: number;
  periodToSlot: Map<number, string>;
  fence: number;
  attemptId: string | null;
  createdIds: Set<string>;
  rollback: Array<() => Promise<void>>;
}): Promise<Array<{ before: SwapClassScheduleRow & Document; after: SwapClassScheduleRow & Document }>> {
  const { schedules, generationId, candidates, row, partner, sourceDay, srcCell, targetDay, newStart, rowStart, rowEnd, periodToSlot, fence, attemptId, createdIds, rollback } = args;

  const pStart = partner?.startPeriodNo ?? newStart;
  const pEnd = partner?.endPeriodNo ?? newStart;
  const partsMeta: Array<{ owner: 'source' | 'partner'; day: number; start: number }> = [];
  if (rowStart <= srcCell - 1) partsMeta.push({ owner: 'source', day: sourceDay, start: rowStart });
  if (srcCell + 1 <= rowEnd) partsMeta.push({ owner: 'source', day: sourceDay, start: srcCell + 1 });
  partsMeta.push({ owner: 'source', day: targetDay, start: newStart });
  if (partner) {
    if (pStart <= newStart - 1) partsMeta.push({ owner: 'partner', day: targetDay, start: pStart });
    if (newStart + 1 <= pEnd) partsMeta.push({ owner: 'partner', day: targetDay, start: newStart + 1 });
    partsMeta.push({ owner: 'partner', day: sourceDay, start: srcCell });
  }

  const relocated: Array<{ before: SwapClassScheduleRow & Document; after: SwapClassScheduleRow & Document }> = [];
  const done = new Set<string>();
  for (const pm of partsMeta) {
    const tpl = pm.owner === 'source' ? (row as RowLike) : (partner as RowLike | null);
    if (!tpl) continue;
    if ((tpl as { scheduleType?: string | null }).scheduleType === 'COURSE') continue; // Java: COURSE parts never trigger relocation

    // The partner cell of the exchange for this owner: the grabbed source cell
    // for the source's parts, the drop cell for the partner's parts.
    const partnerDay = pm.owner === 'source' ? sourceDay : targetDay;
    const partnerPeriod = pm.owner === 'source' ? srcCell : newStart;
    const slotId = periodToSlot.get(partnerPeriod) ?? '';

    for (const other of candidates) {
      const oid = String((other as { _id?: unknown })._id ?? other.scheduleId ?? '');
      if (!oid || done.has(oid)) continue;
      if (createdIds.has(oid)) continue; // the swap's own parts are never displaced
      if (oid === String(row._id)) continue; // swapped-away parent
      if (partner && oid === String(partner._id)) continue; // swapped-away parent
      if ((other.scheduleType ?? null) === 'COURSE') continue; // Java skips COURSE rows — only section-less specials are pinned
      if (other.dayOfWeek !== pm.day) continue;
      const oStart = other.startPeriodNo ?? null;
      const oEnd = other.endPeriodNo ?? oStart;
      if (oStart == null || oEnd == null) continue;
      if (pm.start < oStart || pm.start > oEnd) continue;

      const before = { ...other } as SwapClassScheduleRow & Document;
      await schedules.updateOne(
        { _id: before._id, generationId } as never,
        {
          $set: {
            dayOfWeek: partnerDay,
            startSlotId: slotId,
            endSlotId: slotId,
            startPeriodNo: partnerPeriod,
            endPeriodNo: partnerPeriod,
            manualMutationFence: fence,
            updatedAt: new Date(),
            generationAttemptId: attemptId,
          },
        } as never,
      );
      const after = {
        ...before,
        dayOfWeek: partnerDay,
        startSlotId: slotId,
        endSlotId: slotId,
        startPeriodNo: partnerPeriod,
        endPeriodNo: partnerPeriod,
      } as SwapClassScheduleRow & Document;
      relocated.push({ before, after });
      done.add(oid);
      const beforeSnapshot = before;
      const fenceSnapshot = fence;
      rollback.push(async () => {
        await schedules.updateOne(
          { _id: beforeSnapshot._id, generationId, manualMutationFence: fenceSnapshot } as never,
          {
            $set: {
              dayOfWeek: beforeSnapshot.dayOfWeek,
              startSlotId: beforeSnapshot.startSlotId ?? '',
              endSlotId: beforeSnapshot.endSlotId ?? '',
              startPeriodNo: beforeSnapshot.startPeriodNo ?? partnerPeriod,
              endPeriodNo: beforeSnapshot.endPeriodNo ?? partnerPeriod,
              updatedAt: new Date(0),
            },
            $unset: { manualMutationFence: '' },
          } as never,
        );
      });
    }
  }
  return relocated;
}

/** Cell-mode partner resolution (Java ordering). */
function resolveCellPartner(covering: RowLike[], source: RowLike): RowLike | null {
  const others = covering.filter((t) => {
    const tid = (t as { _id?: string })._id ?? t.scheduleId;
    const sid = (source as { _id?: string })._id ?? source.scheduleId;
    return tid !== sid;
  });
  const course = others.find((t) => {
    if (t.scheduleType !== 'COURSE') return false;
    const sameSem =
      t.semesterNo == null || source.semesterNo == null ? true : t.semesterNo === source.semesterNo;
    const sa = sectionKey(t);
    const sb = sectionKey(source);
    const sameSection = sa === '' || sb === '' ? true : sa === sb;
    return sameSem && sameSection && (t.teachingAssignmentId || t.teachingGroupId);
  });
  if (course) return course;
  const special = others.find((t) => !(t.teachingAssignmentId || t.teachingGroupId));
  if (special) return special;
  const paired = others.find((t) => {
    const sameSem =
      t.semesterNo == null || source.semesterNo == null ? true : t.semesterNo === source.semesterNo;
    const sameSection = sectionKey(t) === '' || sectionKey(source) === '' ? true : sectionKey(t) === sectionKey(source);
    return sameSem && sameSection;
  });
  return paired ?? null;
}

/** Decompose the two sessions around the single exchanged cell (Java swapCell). */
async function decomposeCellExchange(args: {
  schedules: Collection<SwapClassScheduleRow & Document>;
  row: SwapClassScheduleRow & Document;
  partner: SwapClassScheduleRow & Document | null;
  sourceDay: number;
  rowStart: number;
  rowEnd: number;
  srcCell: number;
  newStart: number;
  targetDay: number;
  periodToSlot: Map<number, string>;
  fence: number;
  attemptId: string | null;
  termId: string | null;
}): Promise<SwapClassScheduleRow[]> {
  const { schedules, row, partner, sourceDay, rowStart, rowEnd, srcCell, newStart, targetDay, periodToSlot, fence, attemptId, termId } = args;

  const parts: Array<{ template: RowLike; day: number; start: number; end: number }> = [];
  if (rowStart <= srcCell - 1) parts.push({ template: row as RowLike, day: sourceDay, start: rowStart, end: srcCell - 1 });
  if (srcCell + 1 <= rowEnd) parts.push({ template: row as RowLike, day: sourceDay, start: srcCell + 1, end: rowEnd });
  parts.push({ template: row as RowLike, day: targetDay, start: newStart, end: newStart });
  if (partner) {
    const pStart = partner.startPeriodNo ?? newStart;
    const pEnd = partner.endPeriodNo ?? newStart;
    if (pStart <= newStart - 1) parts.push({ template: partner as RowLike, day: targetDay, start: pStart, end: newStart - 1 });
    if (newStart + 1 <= pEnd) parts.push({ template: partner as RowLike, day: targetDay, start: newStart + 1, end: pEnd });
    parts.push({ template: partner as RowLike, day: sourceDay, start: srcCell, end: srcCell });
  }

  const created: SwapClassScheduleRow[] = [];
  for (const part of parts) {
    const startSlotId = periodToSlot.get(part.start) ?? (part.template as { startSlotId?: string }).startSlotId ?? '';
    const endSlotId = periodToSlot.get(part.end) ?? (part.template as { endSlotId?: string }).endSlotId ?? '';
    // Decomposition copies the template row wholesale and overrides only the
    // fields the exchanged cell changes. Room allocation (roomId, roomNumber,
    // building, roomType, roomFloor, roomCapacity, cohortSize, capacityStatus)
    // is a Next.js extension assigned after generation — it is not part of the
    // Java ClassSchedule entity — so a field whitelist here would silently
    // unassign the room on every decomposed part. The same applies to any other
    // template metadata (sections, staffName, …).
    const doc: SwapClassScheduleRow = {
      ...(part.template as SwapClassScheduleRow),
      _id: crypto.randomUUID(),
      generationId: row.generationId,
      generationAttemptId: attemptId,
      termId,
      dayOfWeek: part.day,
      startSlotId,
      endSlotId,
      startPeriodNo: part.start,
      endPeriodNo: part.end,
      createdAt: new Date(),
      updatedAt: new Date(),
      manualMutationFence: fence,
    } as unknown as SwapClassScheduleRow;
    await schedules.insertOne(doc as never);
    created.push(doc);
  }
  // Parents deleted only after all parts are written.
  await schedules.deleteMany({ _id: { $in: [row._id, ...(partner ? [partner._id] : [])] } } as never);
  return created;
}

export { decomposeCellExchange as _decomposeCellExchangeForTests };
