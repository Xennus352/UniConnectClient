// ============================================================================
// lib/generation/failure-diagnostics.ts
//
// PHASE 32 (P31-B4) — Shared, secret-safe failure classification and
// actionable UI formatting for timetable generation failures.
//
// Pure module (no Node/MongoDB imports): safe to import from both backend
// workers/APIs and client React components.
// ============================================================================

export type GenerationFailureCode =
  | 'novelty_unavailable'
  | 'search_budget_exhausted'
  | 'history_unavailable'
  | 'reservation_conflict'
  | 'invalid_candidate'
  | 'hard_constraint_violation'
  | 'index_unavailable'
  | 'recovery_required'
  | 'generic_failure';

export interface AdminFailureDisplay {
  code: GenerationFailureCode;
  label: string;
  message: string;
  action: string;
}

const KNOWN_CODES: ReadonlySet<string> = new Set<GenerationFailureCode>([
  'novelty_unavailable',
  'search_budget_exhausted',
  'history_unavailable',
  'reservation_conflict',
  'invalid_candidate',
  'hard_constraint_violation',
  'index_unavailable',
  'recovery_required',
  'generic_failure',
]);

/** Strip connection strings, credentials, file paths, and stack traces. */
export function sanitizeFailureMessage(raw: string | null | undefined, maxLen = 280): string {
  if (!raw || typeof raw !== 'string') return '';
  // Take first line only to avoid leaking multi-line stack traces.
  let line = raw.split(/\r?\n/)[0]?.trim() ?? '';
  // Redact MongoDB / HTTP URIs with credentials or hosts.
  line = line.replace(/mongodb(?:\+srv)?:\/\/[^\s]+/gi, '[redacted-uri]');
  line = line.replace(/https?:\/\/[^\s:@]+:[^\s@]+@[^\s]+/gi, '[redacted-uri]');
  // Redact Windows/Unix absolute paths.
  line = line.replace(/[A-Za-z]:\\[^\s:;,)]+/g, '[path]');
  line = line.replace(/\/(?:Users|home|var|etc|opt|srv)\/[^\s:;,)]+/g, '[path]');
  if (line.length > maxLen) {
    line = `${line.slice(0, maxLen - 1)}…`;
  }
  return line;
}

/** Infer a structured failure code from explicit code or failureReport prefix. */
export function classifyFailureCode(
  explicitCode?: string | null,
  failureReport?: string | null,
): GenerationFailureCode {
  if (explicitCode && KNOWN_CODES.has(explicitCode)) {
    return explicitCode as GenerationFailureCode;
  }
  if (explicitCode === 'generation_failed') return 'generic_failure';

  const text = (failureReport ?? '').trim().toLowerCase();
  if (text.startsWith('novelty_unavailable')) return 'novelty_unavailable';
  if (text.startsWith('search_budget_exhausted')) return 'search_budget_exhausted';
  if (text.startsWith('history_unavailable')) return 'history_unavailable';
  if (text.startsWith('reservation_conflict')) return 'reservation_conflict';
  if (text.startsWith('invalid_candidate') || text.startsWith('empty_candidate')) return 'invalid_candidate';
  if (
    text.startsWith('hard_constraint_violation') ||
    text.startsWith('schedule_integrity_failed')
  ) {
    return 'hard_constraint_violation';
  }
  if (text.startsWith('index_unavailable')) return 'index_unavailable';
  if (text.startsWith('recovery_required')) return 'recovery_required';
  return 'generic_failure';
}

/** Map a failed generation's code + report to concise, actionable Admin UI text. */
export function formatGenerationFailureForAdmin(input: {
  noveltyErrorCode?: string | null;
  failureReport?: string | null;
  lastError?: string | null;
}): AdminFailureDisplay {
  const code = classifyFailureCode(
    input.noveltyErrorCode,
    input.failureReport ?? input.lastError,
  );

  switch (code) {
    case 'novelty_unavailable':
      return {
        code,
        label: 'Novelty Unavailable',
        message: 'No candidate met the 20% structural novelty requirement against prior timetables.',
        action: 'Retry with a new draft generation or review existing comparable drafts.',
      };
    case 'search_budget_exhausted':
      return {
        code,
        label: 'Search Budget Exhausted',
        message: 'The bounded solver attempts expired before finding a novel valid timetable.',
        action: 'Retry generation (a new attempt seed may find a novel schedule).',
      };
    case 'history_unavailable':
      return {
        code,
        label: 'History Unavailable',
        message: 'Comparable historical timetables could not be verified, so generation stopped fail-closed.',
        action: 'Verify database health and retry once history queries succeed.',
      };
    case 'reservation_conflict':
      return {
        code,
        label: 'Reservation Conflict',
        message: 'Another concurrent generation reserved or committed a conflicting timetable.',
        action: 'Wait for in-flight generations to settle, then retry.',
      };
    case 'invalid_candidate':
      return {
        code,
        label: 'Invalid Candidate',
        message: 'The solver output failed structural completeness or fingerprint checks.',
        action: 'Check course meeting requirements and retry.',
      };
    case 'hard_constraint_violation':
      return {
        code,
        label: 'Constraint Violation',
        message: 'The candidate failed official hard-constraint integrity validation.',
        action: 'Review teaching assignments, rooms, and section conflicts.',
      };
    case 'index_unavailable':
      return {
        code,
        label: 'Index Unavailable',
        message: 'Required novelty database indexes are missing or incompatible.',
        action: 'Ask an operator to run the novelty index migration before generating.',
      };
    case 'recovery_required':
      return {
        code,
        label: 'Recovery Required',
        message: 'An interrupted generation could not be safely promoted without novelty verification.',
        action: 'Start a fresh draft generation or inspect worker recovery logs.',
      };
    case 'generic_failure':
    default: {
      const safeDetail = sanitizeFailureMessage(input.failureReport ?? input.lastError, 180);
      return {
        code: 'generic_failure',
        label: 'Generation Failed',
        message: safeDetail || 'The background worker could not complete this generation.',
        action: 'Retry generation or inspect worker logs.',
      };
    }
  }
}
