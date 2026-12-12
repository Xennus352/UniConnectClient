// ============================================================================
// lib/generation/novelty-gate.ts
//
// PHASE 29 — Production fail-closed novelty gate & complete history snapshot.
//
// Enforces the exact 8-step validation order before persistence:
//   1. Candidate shape validation         -> invalid_candidate / empty_candidate
//   2. Structural completeness validation -> incomplete_structure / invalid_day /
//                                            invalid_period / invalid_duration
//   3. Structural identity calculation    -> invalid_identity
//   4. Configuration/input fingerprint    -> invalid_fingerprint
//   5. Official hard-constraint check     -> hard_constraint_violation
//   6. Exact duplicate detection          -> exact_duplicate
//   7. Minimum 20% structural distance    -> below_minimum_distance
//   8. Acceptance                         -> ok / first_generation
//
// History retrieval deduplicates by structural identity BEFORE any limit is
// applied (never `limit(3)` before dedup), never uses `resultHash` as
// structural identity, and classifies legacy records safely without mutating
// historical generations.
// ============================================================================

import { createHash } from 'node:crypto';
import { compareSchedules, type ComparablePlacement } from './diversity.ts';
import type { ScheduleIntegrityResult } from './schedule-integrity.ts';
import {
  computeStructuralIdentityV1,
  EMPTY_SHA256_HEX,
} from './structural-identity.ts';
import { computeLegacyUniverseSignatureV1 } from './fingerprints.ts';

export const PRODUCTION_NOVELTY_THRESHOLD_PERCENT = 20;
export const HISTORY_SNAPSHOT_VERSION = 1;
export const COMPARABLE_HISTORY_STATUSES = new Set(['PUBLISHED', 'COMPLETED']);

const VALID_SCHEDULE_TYPES = new Set(['COURSE', 'LMS', 'ASSIGNMENT', 'BREAK']);
const VALID_MEETING_TYPES = new Set(['LECTURE', 'LAB', 'PRACTICAL', 'LISTENING']);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** Structured API/worker error codes required by Phase 29 Step 9 & Phase 32 P31-B4. */
export type NoveltyApiErrorCode =
  | 'novelty_unavailable'
  | 'search_budget_exhausted'
  | 'reservation_conflict'
  | 'invalid_candidate'
  | 'hard_constraint_violation'
  | 'history_unavailable'
  | 'index_unavailable'
  | 'recovery_required'
  | 'generic_failure'
  | 'generation_failed';

export type NoveltyRejectionReason =
  | 'invalid_candidate'
  | 'empty_candidate'
  | 'incomplete_structure'
  | 'invalid_day'
  | 'invalid_period'
  | 'invalid_duration'
  | 'invalid_identity'
  | 'invalid_fingerprint'
  | 'hard_constraint_violation'
  | 'exact_duplicate'
  | 'below_minimum_distance';

export type NoveltyGateReason = 'ok' | 'first_generation' | NoveltyRejectionReason;

export interface NoveltyValidationIssue {
  code: NoveltyRejectionReason;
  rowIndex: number | null;
  field: string;
  message: string;
}

export interface HistoryDistanceEntry {
  generationId: string;
  identity16: string;
  structuralChangedPercent: number;
}

export interface RawHistoryGeneration {
  generationId: string;
  status: string | null;
  finishedAt: Date | string | null;
  rows: ComparablePlacement[];
  configFingerprint?: string | null;
  inputFingerprint?: string | null;
  termId?: string | null;
}

export interface ComparableHistoryEntry {
  generationId: string;
  status: string;
  finishedAt: string | null;
  rows: ComparablePlacement[];
  identity: string;
  identity16: string;
  rowCount: number;
  source: 'fingerprinted' | 'legacy_universe_match';
}

export interface ComparableHistorySnapshot {
  version: number;
  historyFingerprint: string;
  configFingerprint: string;
  inputFingerprint: string;
  capturedAt: string;
  entryCount: number;
  entries: ComparableHistoryEntry[];
  identitySet: Set<string>;
  legacyMatchedCount: number;
  unclassifiedLegacyCount: number;
  deduplicatedCount: number;
}

export interface NoveltyGateOptions {
  thresholdPercent?: number;
  integrityResult?: ScheduleIntegrityResult | null;
  requireIntegrity?: boolean;
  configFingerprint?: string | null;
  inputFingerprint?: string | null;
  requireFingerprints?: boolean;
  requireExplicitDuration?: boolean;
}

export interface NoveltyGateResult {
  acceptable: boolean;
  reason: NoveltyGateReason;
  issues: NoveltyValidationIssue[];
  identity: string | null;
  identity16: string | null;
  rowCount: number | null;
  threshold: number;
  minDistance: number | null;
  distanceToEach: HistoryDistanceEntry[];
  duplicateOfGenerationId: string | null;
  configFingerprint: string | null;
  inputFingerprint: string | null;
  checkedAt: string;
  historyEntryCount: number;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isIntInRange(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= min && v <= max;
}

function toIso(v: Date | string | null | undefined): string | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Build a complete, deduplicated comparable history snapshot.
 * Deduplicates by structural identity BEFORE any cap/limit is applied.
 * Handles legacy records without persisted fingerprints safely via optional
 * `expectedLegacyUniverse` (never silently skipping comparable legacy history).
 */
export function buildComparableHistorySnapshot(params: {
  rawEntries: RawHistoryGeneration[];
  configFingerprint: string;
  inputFingerprint: string;
  termId?: string | null;
  expectedLegacyUniverse?: string | null;
}): ComparableHistorySnapshot {
  const { rawEntries, configFingerprint, inputFingerprint, termId, expectedLegacyUniverse } = params;
  const seenIdentities = new Set<string>();
  const entries: ComparableHistoryEntry[] = [];
  let legacyMatchedCount = 0;
  let unclassifiedLegacyCount = 0;
  let deduplicatedCount = 0;

  // Deterministic oldest-first ordering before dedup
  const ordered = [...rawEntries].sort((a, b) => {
    const af = toIso(a.finishedAt) ?? '';
    const bf = toIso(b.finishedAt) ?? '';
    if (af !== bf) return af.localeCompare(bf);
    return String(a.generationId).localeCompare(String(b.generationId));
  });

  for (const raw of ordered) {
    if (!raw.status || !COMPARABLE_HISTORY_STATUSES.has(raw.status)) continue;
    if (!Array.isArray(raw.rows) || raw.rows.length === 0) continue;

    const hasBothFps = isNonEmptyString(raw.configFingerprint) && isNonEmptyString(raw.inputFingerprint);
    let source: 'fingerprinted' | 'legacy_universe_match';

    if (hasBothFps) {
      if (raw.configFingerprint !== configFingerprint || raw.inputFingerprint !== inputFingerprint) {
        continue; // structurally different configuration/input
      }
      source = 'fingerprinted';
    } else {
      // Legacy generation without stored fingerprints: check same term + legacy universe signature
      if (termId && raw.termId && raw.termId !== termId) continue;
      if (expectedLegacyUniverse) {
        const legacySig = computeLegacyUniverseSignatureV1(raw.rows);
        if (legacySig !== expectedLegacyUniverse) continue;
        source = 'legacy_universe_match';
        legacyMatchedCount++;
      } else {
        // Cannot reliably classify without expectedLegacyUniverse -> include safely if same term
        // so we never silently skip a potentially comparable legacy schedule.
        if (termId && raw.termId === termId) {
          source = 'legacy_universe_match';
          legacyMatchedCount++;
        } else {
          unclassifiedLegacyCount++;
          continue;
        }
      }
    }

    let idObj;
    try {
      idObj = computeStructuralIdentityV1(raw.rows);
    } catch {
      continue;
    }

    if (seenIdentities.has(idObj.identity)) {
      deduplicatedCount++;
      continue;
    }
    seenIdentities.add(idObj.identity);

    entries.push({
      generationId: raw.generationId,
      status: raw.status,
      finishedAt: toIso(raw.finishedAt),
      rows: raw.rows,
      identity: idObj.identity,
      identity16: idObj.identity16,
      rowCount: idObj.rowCount,
      source,
    });
  }

  const historyFingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        version: HISTORY_SNAPSHOT_VERSION,
        configFingerprint,
        inputFingerprint,
        identities: entries.map((e) => e.identity),
      }),
      'utf8',
    )
    .digest('hex');

  return {
    version: HISTORY_SNAPSHOT_VERSION,
    historyFingerprint,
    configFingerprint,
    inputFingerprint,
    capturedAt: new Date().toISOString(),
    entryCount: entries.length,
    entries,
    identitySet: seenIdentities,
    legacyMatchedCount,
    unclassifiedLegacyCount,
    deduplicatedCount,
  };
}

export function mapGateReasonToApiError(reason: NoveltyRejectionReason): NoveltyApiErrorCode {
  switch (reason) {
    case 'invalid_candidate':
    case 'empty_candidate':
    case 'incomplete_structure':
    case 'invalid_day':
    case 'invalid_period':
    case 'invalid_duration':
    case 'invalid_identity':
    case 'invalid_fingerprint':
      return 'invalid_candidate';
    case 'hard_constraint_violation':
      return 'hard_constraint_violation';
    case 'exact_duplicate':
    case 'below_minimum_distance':
      return 'novelty_unavailable';
  }
}

/**
 * Fail-closed 8-step production novelty gate.
 */
export function evaluateNoveltyGate(
  candidate:
    | ComparablePlacement[]
    | {
        rows: ComparablePlacement[];
        configFingerprint?: string | null;
        inputFingerprint?: string | null;
        identity?: string | null;
      }
    | null
    | undefined,
  snapshot: ComparableHistorySnapshot | null,
  options: NoveltyGateOptions = {},
): NoveltyGateResult {
  const now = new Date().toISOString();
  const threshold = options.thresholdPercent ?? PRODUCTION_NOVELTY_THRESHOLD_PERCENT;
  const requireIntegrity = options.requireIntegrity ?? true;
  const historyEntryCount = snapshot ? snapshot.entryCount : 0;

  const fail = (
    reason: NoveltyRejectionReason,
    issue: NoveltyValidationIssue,
    extra: Partial<NoveltyGateResult> = {},
  ): NoveltyGateResult => ({
    acceptable: false,
    reason,
    issues: [issue],
    identity: extra.identity ?? null,
    identity16: extra.identity ? extra.identity.slice(0, 16) : null,
    rowCount: extra.rowCount ?? null,
    threshold,
    minDistance: extra.minDistance ?? null,
    distanceToEach: extra.distanceToEach ?? [],
    duplicateOfGenerationId: extra.duplicateOfGenerationId ?? null,
    configFingerprint: extra.configFingerprint ?? null,
    inputFingerprint: extra.inputFingerprint ?? null,
    checkedAt: now,
    historyEntryCount,
  });

  // Step 1: Candidate shape & emptiness
  if (candidate === null || candidate === undefined) {
    return fail('invalid_candidate', {
      code: 'invalid_candidate',
      rowIndex: null,
      field: 'candidate',
      message: 'Candidate is null or undefined',
    });
  }

  let rawRows: unknown;
  let envConfigFp: unknown;
  let envInputFp: unknown;
  let envIdentity: unknown;
  let hasEnvConfigFp = false;
  let hasEnvInputFp = false;
  let hasEnvIdentity = false;

  if (Array.isArray(candidate)) {
    rawRows = candidate;
  } else if (isPlainObject(candidate) && 'rows' in candidate) {
    rawRows = candidate.rows;
    hasEnvConfigFp = 'configFingerprint' in candidate;
    hasEnvInputFp = 'inputFingerprint' in candidate;
    hasEnvIdentity = 'identity' in candidate;
    envConfigFp = candidate.configFingerprint;
    envInputFp = candidate.inputFingerprint;
    envIdentity = candidate.identity;
  } else {
    return fail('invalid_candidate', {
      code: 'invalid_candidate',
      rowIndex: null,
      field: 'candidate',
      message: 'Candidate must be a placement array or envelope object with `rows`',
    });
  }

  if (!Array.isArray(rawRows)) {
    return fail('invalid_candidate', {
      code: 'invalid_candidate',
      rowIndex: null,
      field: 'rows',
      message: 'Candidate `rows` is not an array',
    });
  }

  if (rawRows.length === 0) {
    return fail('empty_candidate', {
      code: 'empty_candidate',
      rowIndex: null,
      field: 'rows',
      message: 'Candidate schedule rows are empty',
    });
  }

  // Step 2: Structural completeness
  for (let i = 0; i < rawRows.length; i++) {
    const r = rawRows[i];
    if (!isPlainObject(r)) {
      return fail('invalid_candidate', {
        code: 'invalid_candidate',
        rowIndex: i,
        field: `rows[${i}]`,
        message: `Row ${i} is not an object`,
      });
    }
    if (!isNonEmptyString(r.scheduleType) || !VALID_SCHEDULE_TYPES.has(r.scheduleType)) {
      return fail('incomplete_structure', {
        code: 'incomplete_structure',
        rowIndex: i,
        field: 'scheduleType',
        message: `Row ${i} has missing or invalid scheduleType`,
      }, { rowCount: rawRows.length });
    }
    if (
      !Array.isArray(r.sectionIds) ||
      r.sectionIds.length === 0 ||
      !r.sectionIds.every((s) => isNonEmptyString(s))
    ) {
      return fail('incomplete_structure', {
        code: 'incomplete_structure',
        rowIndex: i,
        field: 'sectionIds',
        message: `Row ${i} is missing non-empty sectionIds`,
      }, { rowCount: rawRows.length });
    }
    const hasSem =
      isNonEmptyString(r.semesterId) ||
      (typeof r.semesterNo === 'number' && Number.isInteger(r.semesterNo) && r.semesterNo >= 1);
    if (!hasSem) {
      return fail('incomplete_structure', {
        code: 'incomplete_structure',
        rowIndex: i,
        field: 'semester',
        message: `Row ${i} is missing valid semesterId/semesterNo`,
      }, { rowCount: rawRows.length });
    }
    if (r.scheduleType === 'COURSE') {
      if (!isNonEmptyString(r.courseCode)) {
        return fail('incomplete_structure', {
          code: 'incomplete_structure',
          rowIndex: i,
          field: 'courseCode',
          message: `Row ${i} is missing courseCode`,
        }, { rowCount: rawRows.length });
      }
      if (!isNonEmptyString(r.teachingAssignmentId) && !isNonEmptyString(r.teachingGroupId)) {
        return fail('incomplete_structure', {
          code: 'incomplete_structure',
          rowIndex: i,
          field: 'teachingAssignmentId',
          message: `Row ${i} is missing teachingAssignmentId/teachingGroupId`,
        }, { rowCount: rawRows.length });
      }
      if (!isNonEmptyString(r.meetingType) || !VALID_MEETING_TYPES.has(r.meetingType)) {
        return fail('incomplete_structure', {
          code: 'incomplete_structure',
          rowIndex: i,
          field: 'meetingType',
          message: `Row ${i} has missing or invalid meetingType`,
        }, { rowCount: rawRows.length });
      }
    }
    if (!isIntInRange(r.dayOfWeek, 1, 5)) {
      return fail('invalid_day', {
        code: 'invalid_day',
        rowIndex: i,
        field: 'dayOfWeek',
        message: `Row ${i} has invalid dayOfWeek`,
      }, { rowCount: rawRows.length });
    }
    if (
      !isIntInRange(r.startPeriodNo, 1, 6) ||
      !isIntInRange(r.endPeriodNo, 1, 6) ||
      r.startPeriodNo > r.endPeriodNo
    ) {
      return fail('invalid_period', {
        code: 'invalid_period',
        rowIndex: i,
        field: 'period',
        message: `Row ${i} has invalid period range`,
      }, { rowCount: rawRows.length });
    }
    const span = r.endPeriodNo - r.startPeriodNo + 1;
    const hasDur = 'duration' in r;
    if (options.requireExplicitDuration && !hasDur) {
      return fail('invalid_duration', {
        code: 'invalid_duration',
        rowIndex: i,
        field: 'duration',
        message: `Row ${i} is missing explicit duration`,
      }, { rowCount: rawRows.length });
    }
    if (hasDur && (!isIntInRange(r.duration, 1, 6) || r.duration !== span)) {
      return fail('invalid_duration', {
        code: 'invalid_duration',
        rowIndex: i,
        field: 'duration',
        message: `Row ${i} duration does not match period span`,
      }, { rowCount: rawRows.length });
    }
  }

  const rows = rawRows as ComparablePlacement[];

  // Step 3: Structural identity calculation
  let identity: string;
  try {
    const idObj = computeStructuralIdentityV1(rows);
    identity = idObj.identity;
  } catch (err) {
    return fail('invalid_identity', {
      code: 'invalid_identity',
      rowIndex: null,
      field: 'identity',
      message: err instanceof Error ? err.message : 'Failed to compute structural identity',
    }, { rowCount: rows.length });
  }

  if (!SHA256_HEX_RE.test(identity) || identity === EMPTY_SHA256_HEX) {
    return fail('invalid_identity', {
      code: 'invalid_identity',
      rowIndex: null,
      field: 'identity',
      message: 'Computed structural identity is invalid',
    }, { rowCount: rows.length });
  }

  if (
    hasEnvIdentity &&
    (!isNonEmptyString(envIdentity) || !SHA256_HEX_RE.test(envIdentity) || envIdentity !== identity)
  ) {
    return fail('invalid_identity', {
      code: 'invalid_identity',
      rowIndex: null,
      field: 'identity',
      message: 'Envelope identity is malformed or mismatched',
    }, { rowCount: rows.length });
  }

  // Step 4: Fingerprint validation
  const rawConfigFp =
    'configFingerprint' in options
      ? options.configFingerprint
      : hasEnvConfigFp
        ? envConfigFp
        : snapshot?.configFingerprint;
  const rawInputFp =
    'inputFingerprint' in options
      ? options.inputFingerprint
      : hasEnvInputFp
        ? envInputFp
        : snapshot?.inputFingerprint;

  const checkFp =
    Boolean(options.requireFingerprints) ||
    'configFingerprint' in options ||
    'inputFingerprint' in options ||
    hasEnvConfigFp ||
    hasEnvInputFp ||
    snapshot !== null;

  if (checkFp && (!isNonEmptyString(rawConfigFp) || !isNonEmptyString(rawInputFp))) {
    return fail('invalid_fingerprint', {
      code: 'invalid_fingerprint',
      rowIndex: null,
      field: 'fingerprint',
      message: 'Missing or invalid configuration/input fingerprint',
    }, { identity, rowCount: rows.length });
  }

  if (snapshot !== null) {
    if (!isNonEmptyString(snapshot.configFingerprint) || !isNonEmptyString(snapshot.inputFingerprint)) {
      return fail('invalid_fingerprint', {
        code: 'invalid_fingerprint',
        rowIndex: null,
        field: 'snapshot.fingerprint',
        message: 'History snapshot has invalid fingerprints',
      }, { identity, rowCount: rows.length });
    }
    if (rawConfigFp !== snapshot.configFingerprint || rawInputFp !== snapshot.inputFingerprint) {
      return fail('invalid_fingerprint', {
        code: 'invalid_fingerprint',
        rowIndex: null,
        field: 'fingerprint',
        message: 'Candidate fingerprints do not match history snapshot',
      }, { identity, rowCount: rows.length });
    }
  }

  const configFingerprint = isNonEmptyString(rawConfigFp) ? rawConfigFp : null;
  const inputFingerprint = isNonEmptyString(rawInputFp) ? rawInputFp : null;

  // Step 5: Official hard-constraint validation
  if (requireIntegrity) {
    const ir = options.integrityResult;
    const issueCount = Array.isArray(ir?.issues) ? ir.issues.length : 0;
    if (!ir || typeof ir.ok !== 'boolean' || !ir.ok || issueCount > 0) {
      return fail('hard_constraint_violation', {
        code: 'hard_constraint_violation',
        rowIndex: null,
        field: 'integrityResult',
        message: !ir
          ? 'Missing official hard-constraint validation result'
          : `Official hard-constraint validation failed (${issueCount} issue(s))`,
      }, { identity, rowCount: rows.length, configFingerprint, inputFingerprint });
    }
  }

  // First generation (empty comparable history) — accepted only after Steps 1-5 pass
  if (!snapshot || snapshot.entries.length === 0) {
    return {
      acceptable: true,
      reason: 'first_generation',
      issues: [],
      identity,
      identity16: identity.slice(0, 16),
      rowCount: rows.length,
      threshold,
      minDistance: null,
      distanceToEach: [],
      duplicateOfGenerationId: null,
      configFingerprint,
      inputFingerprint,
      checkedAt: now,
      historyEntryCount: 0,
    };
  }

  // Step 6: Exact duplicate detection
  if (snapshot.identitySet.has(identity)) {
    const dup = snapshot.entries.find((e) => e.identity === identity) ?? null;
    const distanceToEach: HistoryDistanceEntry[] = snapshot.entries.map((e) => ({
      generationId: e.generationId,
      identity16: e.identity16,
      structuralChangedPercent:
        e.identity === identity ? 0 : compareSchedules(rows, e.rows).structuralChangedPercent,
    }));
    return fail('exact_duplicate', {
      code: 'exact_duplicate',
      rowIndex: null,
      field: 'identity',
      message: `Duplicate of schedule ${dup?.generationId ?? 'unknown'}`,
    }, {
      identity,
      rowCount: rows.length,
      minDistance: 0,
      distanceToEach,
      duplicateOfGenerationId: dup?.generationId ?? null,
      configFingerprint,
      inputFingerprint,
    });
  }

  // Step 7: Minimum 20% structural distance validation
  if (!Number.isFinite(threshold) || threshold <= 0) {
    return fail('below_minimum_distance', {
      code: 'below_minimum_distance',
      rowIndex: null,
      field: 'threshold',
      message: `Invalid threshold: ${String(threshold)}`,
    }, { identity, rowCount: rows.length, configFingerprint, inputFingerprint });
  }

  const distanceToEach: HistoryDistanceEntry[] = snapshot.entries.map((e) => ({
    generationId: e.generationId,
    identity16: e.identity16,
    structuralChangedPercent: compareSchedules(rows, e.rows).structuralChangedPercent,
  }));
  const minDistance = Math.min(...distanceToEach.map((d) => d.structuralChangedPercent));

  if (!Number.isFinite(minDistance) || minDistance < threshold) {
    return fail('below_minimum_distance', {
      code: 'below_minimum_distance',
      rowIndex: null,
      field: 'minDistance',
      message: `Minimum structural distance ${minDistance}% is below ${threshold}%`,
    }, {
      identity,
      rowCount: rows.length,
      minDistance,
      distanceToEach,
      configFingerprint,
      inputFingerprint,
    });
  }

  // Step 8: Acceptance
  return {
    acceptable: true,
    reason: 'ok',
    issues: [],
    identity,
    identity16: identity.slice(0, 16),
    rowCount: rows.length,
    threshold,
    minDistance,
    distanceToEach,
    duplicateOfGenerationId: null,
    configFingerprint,
    inputFingerprint,
    checkedAt: now,
    historyEntryCount,
  };
}
