// lib/publish-confirmation.ts
//
// Pure decision logic for the publish-confirmation dialog. The component in
// components/lecturer/sections.tsx renders and wires this; the tests run the
// decision paths exactly as the UI does. No DOM, no network, no Next — keep it
// pure so the seven required scenarios are unit-testable.
//
// Design rules (from the required UX):
//   1. Never display fabricated or stale generation info. The component must
//      re-fetch the current PUBLISHED state immediately before confirmation.
//   2. If the currently PUBLISHED generation changed while the dialog was open,
//      the flow must transition to 'changed' and demand a fresh confirmation.
//   3. Cancel never emits an API call.
//   4. Confirm uses the existing real publication API, once, after the
//      freshness check passes.
//   5. Unauthorized actors are denied here; the server re-checks independently.

export type PublishActorRole = 'hod' | 'admin' | 'lecturer';

export interface PublicGenerationInfo {
  generationId: string;
  academicYear: string | number | null;
  termId: string;
  termLabel: string | null;
  examTypeId: string | null;
  examTypeName: string | null;
  status: string;
}

export type PublishDialogStep =
  | 'confirm'
  | 'changed-while-open'
  | 'publishing'
  | 'published'
  | 'error'
  | 'unauthorized';

export interface PublishDialogState {
  step: PublishDialogStep;
  /** The currently PUBLISHED generation observed at dialog open time (null = none). */
  currentPublished: PublicGenerationInfo | null;
  /** The generation the user is about to publish (must be COMPLETED). */
  next: PublicGenerationInfo;
  /** Human-readable demotion notice, or null when nothing would be demoted. */
  demoteNotice: string | null;
  /** Server error message; null otherwise. */
  errorMessage: string | null;
}

export function isPublishableStatus(status: string | null | undefined): boolean {
  return status === 'COMPLETED';
}

export function isSamePublishedList(a: PublicGenerationInfo | null, b: PublicGenerationInfo | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.generationId === b.generationId && a.status === b.status;
}

/** Build the human-readable demotion notice, or null when nothing would be demoted. */
export function buildDemoteNotice(current: PublicGenerationInfo | null, next: PublicGenerationInfo): string | null {
  if (!current) return null;
  const curExam = current.examTypeName ?? current.examTypeId ?? 'Unknown exam type';
  const nextExam = next.examTypeName ?? next.examTypeId ?? 'Unknown exam type';
  return `Publishing this generation will demote the currently PUBLISHED ${curExam} generation (${current.generationId}) in this term to COMPLETED.`;
}

export function canOpenPublishDialog(actorRole: PublishActorRole): boolean {
  return actorRole === 'hod' || actorRole === 'admin';
}

export interface PublishConfirmDecision {
  state: PublishDialogState;
  /** What the component should do next. */
  action: 'SHOW_CONFIRM' | 'REQUIRES_FRESH_CONFIRMATION' | 'PUBLISH_NOW' | 'CLOSE' | 'BLOCKED';
  /** Present only when action === 'PUBLISH_NOW' — the generation id to publish. */
  publishOf?: string;
}

export interface ConfirmParams {
  actorRole: PublishActorRole;
  next: PublicGenerationInfo;
  /** Result of the fresh re-fetch, performed at the moment Confirm is pressed. */
  freshlyFetchedPublished: PublicGenerationInfo | null;
  /** The generation that was currently PUBLISHED when the dialog was opened. */
  baselinePublished: PublicGenerationInfo | null;
}

/**
 * The single decision function invoked by the dialog component:
 *   1. unauthorized → BLOCKED (no API call)
 *   2. next not COMPLETED → BLOCKED (publish only after validation holds a COMPLETED)
 *   3. publish-confirmation → if the current PUBLISHED changed since the dialog opened
 *      → REQUIRES_FRESH_CONFIRMATION (the UI must re-render and ask again)
 *   4. otherwise → PUBLISH_NOW with the correct generationId
 */
export function confirmPublishDecision(params: ConfirmParams): PublishConfirmDecision {
  const { actorRole, next, freshlyFetchedPublished, baselinePublished } = params;

  if (!canOpenPublishDialog(actorRole)) {
    return {
      state: {
        step: 'unauthorized',
        currentPublished: baselinePublished,
        next,
        demoteNotice: buildDemoteNotice(baselinePublished, next),
        errorMessage: 'Only HODs and system admins may publish a timetable.',
      },
      action: 'BLOCKED',
    };
  }
  if (!isPublishableStatus(next.status)) {
    return {
      state: {
        step: 'error',
        currentPublished: baselinePublished,
        next,
        demoteNotice: buildDemoteNotice(baselinePublished, next),
        errorMessage: `Generation ${next.generationId} is ${next.status ?? 'not in status COMPLETED'}; publish is only possible after generation completes.`,
      },
      action: 'BLOCKED',
    };
  }
  if (!isSamePublishedList(baselinePublished, freshlyFetchedPublished)) {
    return {
      state: {
        step: 'changed-while-open',
        currentPublished: freshlyFetchedPublished,
        next,
        demoteNotice: buildDemoteNotice(freshlyFetchedPublished, next),
        errorMessage: null,
      },
      action: 'REQUIRES_FRESH_CONFIRMATION',
    };
  }
  return {
    state: {
      step: 'publishing',
      currentPublished: freshlyFetchedPublished,
      next,
      demoteNotice: buildDemoteNotice(freshlyFetchedPublished, next),
      errorMessage: null,
    },
    action: 'PUBLISH_NOW',
    publishOf: next.generationId,
  };
}

export interface PublishErrorDecision {
  step: 'error';
  errorMessage: string;
}

/** Maps an authorisation/conflict/validation failure from the publication API to a re-confirmable error. */
export function publishError(error: unknown, next: PublicGenerationInfo, currentPublished: PublicGenerationInfo | null): PublishErrorDecision {
  const message =
    typeof error === 'object' && error !== null && 'message' in error
      ? String((error as { message: unknown }).message)
      : 'Publication failed.';
  return { step: 'error', errorMessage: message };
}

export function describeDemoteLine(next: PublicGenerationInfo, current: PublicGenerationInfo | null): string {
  const curExam = current?.examTypeName ?? current?.examTypeId ?? 'currently published exam type';
  const nextExam = next.examTypeName ?? next.examTypeId ?? 'this exam type';
  if (!current) return `No generation is currently published in this term; publishing ${nextExam} will make it the published timetable.`;
  return `Publishing ${nextExam} (${next.generationId}) will demote the currently published ${curExam} (${current.generationId}) to COMPLETED.`;
}

/**
 * Exam-type inference from a persisted scope dict (e.g. {"semester-2": [...],
 * "semester-4": [...]}). A persisted scope carries no examTypeId, so the
 * dialog derives the label from semester parity and labels it as inferred.
 * Midterm = odd semesters present; Final = even semesters present.
 */
export function examTypeNameFromSemesterParity(persistedScope: Record<string, string[]> | null | undefined): string | null {
  if (!persistedScope) return null;
  const semNos = Object.keys(persistedScope)
    .map((k) => Number(String(k).replace('semester-', '')))
    .filter((n) => Number.isFinite(n));
  if (!semNos.length) return null;
  const mid = semNos.filter((n) => n % 2 === 1).length;
  const fin = semNos.filter((n) => n % 2 === 0).length;
  if (mid > 0 && fin === 0) return 'Mid Term (inferred)';
  if (fin > 0 && mid === 0) return 'Final Term (inferred)';
  return null;
}

export interface PublishDialogDisplay {
  title: string;
  currentPublished: PublicGenerationInfo | null;
  currentExamLabel: string;
  currentGenLabel: string;
  next: PublicGenerationInfo;
  nextExamLabel: string;
  nextGenLabel: string;
  warning: string | null;
  confirmLabel: string;
  cancelLabel: string;
  canConfirm: boolean;
  tone: 'primary' | 'danger';
}

export function buildPublishDialogDisplay(state: Omit<PublishDialogState, 'errorMessage'> & { errorMessage: string | null }, actorRole: PublishActorRole): PublishDialogDisplay {
  const nextExamLabel = state.next.examTypeName ?? state.next.examTypeId ?? 'Unknown exam type';
  const nextGenLabel = `${state.next.generationId} (${state.next.academicYear ?? '?'})`;
  const currentExamLabel = state.currentPublished?.examTypeName ?? state.currentPublished?.examTypeId ?? 'None (no currently published generation)';
  const currentGenLabel = state.currentPublished
    ? `${state.currentPublished.generationId} (${state.currentPublished.academicYear ?? '?'})`
    : '—';
  const hasDemotion = Boolean(state.currentPublished);
  const warning = hasDemotion
    ? `Publishing ${nextExamLabel} (${state.next.generationId}) will demote the currently published generation in this term (${state.currentPublished!.generationId}) to COMPLETED.`
    : 'No generation is currently published in this term — publishing this one will make it the live timetable for the term.';
  return {
    title: 'Confirm Timetable Publication',
    currentPublished: state.currentPublished,
    currentExamLabel,
    currentGenLabel,
    next: state.next,
    nextExamLabel,
    nextGenLabel,
    warning,
    confirmLabel: 'Confirm Publish',
    cancelLabel: 'Cancel',
    canConfirm: canOpenPublishDialog(actorRole) && isPublishableStatus(state.next.status) && state.step !== 'unauthorized',
    tone: hasDemotion ? 'danger' : 'primary',
  };
}
