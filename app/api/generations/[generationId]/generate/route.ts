import 'server-only';
import { NextResponse } from 'next/server';
import type { Document } from 'mongodb';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, getDb } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';
import { GenerationLifecycleCoordinator } from '@/lib/generation/lifecycle-coordinator';
import { readGenerationMutationState } from '@/lib/generation/mutation-lease';
import type { GenerationDoc } from '@/lib/generation/worker';
import { loadSolverInput, parseGenerationScope } from '@/lib/generation/input-loader';
import { validateCmrForGeneration } from '@/lib/generation/cmr-validation';
import { generateCryptoSeed } from '@/lib/generation/seed';
import { resolveParity } from '@/lib/timetable';
import {
  parseScopeBody,
  scopeToMap,
  type SemesterScopeSelection,
} from '@/lib/generation/request-scope';
import { emitTimetableEvent } from '@/lib/timetable-realtime';

interface GenerateBody {
  examTypeId?: string | null;
  semesters?: SemesterScopeSelection[];
  autoBindCurriculum?: boolean | null;
  /**
   * Set only after the user has reviewed CMR warnings and explicitly chosen to
   * continue. DEFINITE_INVALID issues are never overridable.
   */
  acknowledgeWarnings?: boolean;
}

type Ctx = { params: Promise<{ generationId: string }> };

/**
 * POST /api/generations/[generationId]/generate — enqueue timetable generation.
 *
 * The HTTP request never solves and never writes schedule rows. It persists the
 * requested scope, then inserts a durable job and makes the generation
 * claimable. A separately started, opt-in dispatcher performs the solve with
 * attempt fencing, lease recovery, and timeout enforcement.
 */
export async function POST(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { generationId } = await params;

  const guard = await requireHodOrAdmin(identity);
  if (!guard.ok) {
    return NextResponse.json({ message: guard.message }, { status: 403 });
  }

  const body = (await request.json().catch(() => null)) as GenerateBody | null;
  const scope = parseScopeBody(body);

  const generations = collection<GenerationDoc & Document>(COL.generationSessions);
  const generation = await generations.findOne({ _id: generationId });
  if (!generation) return notFound('Generation not found');

  if (generation.status === 'GENERATING') {
    return NextResponse.json(
      { message: 'Generation is already running', generationId },
      { status: 409 },
    );
  }
  // PUBLISHED generations are allowed: this enqueues an in-place re-solve whose
  // result atomically replaces the live timetable at completion.
  // Block only when ANOTHER user occupies the draft (edit/publish lease).
  // The caller may regenerate their own draft — the lease token is the
  // caller's user id since Phase 2G74, so self-held leases are fine.
  const leaseState = await readGenerationMutationState(getDb(), generationId);
  const leaseLive =
    leaseState.found &&
    leaseState.leaseOwner &&
    leaseState.leaseExpiresAt &&
    leaseState.leaseExpiresAt > new Date();
  if (leaseLive && leaseState.leaseOwner !== identity.userId) {
    return NextResponse.json(
      {
        message:
          'The timetable draft is being edited or published by another user; retry generation when that operation finishes',
        generationId,
      },
      { status: 409 },
    );
  }

  // -------------------------------------------------------------------------
  // Authoritative CMR validation. This runs before scope persistence and
  // before any job is enqueued, so no solver work can start for a scope that
  // is structurally impossible. Warnings require explicit acknowledgement.
  // -------------------------------------------------------------------------
  const effectiveScope = scope
    ? scopeToMap(scope)
    : parseGenerationScope(generation.scope ?? generation.scopeJson ?? null);

  // Resolve the effective term & exam type. If the user switched the Exam Type
  // dropdown inside the workspace (e.g. Midterm -> Final), rebind this draft to
  // the matching academic term for the same academic year so its termId,
  // history, and published slot always match the selected exam type & semesters.
  const termDoc = await collection<{
    _id: string;
    academicYear?: number | string | null;
    examTypeId?: string | null;
  }>(COL.academicTerms).findOne({ _id: generation.termId });

  let effectiveTermId = generation.termId;
  let effectiveExamTypeId = termDoc?.examTypeId ?? null;

  if (body?.examTypeId && body.examTypeId !== effectiveExamTypeId) {
    const matchingTerm =
      (termDoc?.academicYear != null
        ? await collection<{ _id: string; examTypeId?: string | null }>(COL.academicTerms).findOne({
            academicYear: termDoc.academicYear,
            examTypeId: body.examTypeId,
          })
        : null) ??
      (await collection<{ _id: string; examTypeId?: string | null }>(COL.academicTerms).findOne({
        examTypeId: body.examTypeId,
      }));
    if (!matchingTerm) {
      return NextResponse.json(
        {
          message: 'No academic term exists for the selected exam type.',
          generationId,
        },
        { status: 400 },
      );
    }
    effectiveTermId = matchingTerm._id;
    effectiveExamTypeId = body.examTypeId;
  }

  // Enforce semester-parity consistency with the effective exam type:
  // Midterm (First Term) -> odd semesters (1, 3, 5, 7) only.
  // Final (Second Term) -> even semesters (2, 4, 6, 8) only.
  if (effectiveExamTypeId) {
    const parityResult = await resolveParity(effectiveExamTypeId);
    if (!parityResult.ok) {
      return NextResponse.json({ message: parityResult.message, generationId }, { status: 400 });
    }
    if (parityResult.parity !== null && effectiveScope && effectiveScope.size > 0) {
      const requestedSemIds = [...effectiveScope.keys()];
      const semDocs = await collection<{ _id: string; semesterNo: number }>(COL.semesters)
        .find({ _id: { $in: requestedSemIds } })
        .toArray();
      const mismatched = semDocs.filter((s) => s.semesterNo % 2 !== parityResult.parity);
      if (mismatched.length > 0) {
        const isMid = parityResult.parity === 1;
        const badLabels = mismatched
          .map((s) => `Semester ${s.semesterNo}`)
          .sort()
          .join(', ');
        return NextResponse.json(
          {
            message: isMid
              ? `Midterm (First Term) only allows odd semesters (1, 3, 5, 7); cannot generate ${badLabels}.`
              : `Final (Second Term) only allows even semesters (2, 4, 6, 8); cannot generate ${badLabels}.`,
            generationId,
          },
          { status: 400 },
        );
      }
    }
  }

  try {
    const input = await loadSolverInput(getDb(), {
      generationId,
      termId: effectiveTermId,
      scope: effectiveScope,
    });
    const validation = validateCmrForGeneration(input);
    if (validation.status === 'INVALID') {
      return NextResponse.json(
        {
          message: 'The selected scope has CMR issues that make generation impossible',
          status: validation.status,
          issues: validation.issues,
          summary: validation.summary,
          generationId,
        },
        { status: 422 },
      );
    }
    if (validation.status === 'WARNING' && !body?.acknowledgeWarnings) {
      return NextResponse.json(
        {
          message:
            'The selected scope has CMR warnings; review them and confirm before generating',
          status: validation.status,
          requiresConfirmation: true,
          issues: validation.issues,
          summary: validation.summary,
          generationId,
        },
        { status: 422 },
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json(
      { message: `CMR validation failed: ${message}`, generationId },
      { status: 500 },
    );
  }

  const updaterName =
    guard.staff?.staffName || identity.name || identity.email || identity.userId;
  const updaterRole: 'hod' | 'admin' = guard.staff ? 'hod' : 'admin';
  const updaterId = guard.staff?._id ?? identity.userId;
  const now = new Date();

  const updateFields: Record<string, unknown> = {
    updatedAt: now,
    updatedByStaffId: updaterId,
    updatedByRole: updaterRole,
    updatedByName: updaterName,
  };
  if (
    generation.status === 'COMPLETED' ||
    generation.status === 'PUBLISHED' ||
    generation.status === 'FAILED'
  ) {
    // Explicit user-triggered regeneration gets a fresh seed so it produces a
    // genuinely new schedule rather than replaying the superseded attempt's seed.
    updateFields.randomSeed = generateCryptoSeed();
  }
  if (effectiveTermId !== generation.termId) {
    updateFields.termId = effectiveTermId;
  }
  if (scope) {
    updateFields.scope = scope;
    updateFields.scopeJson = null;
  }

  const updated = await generations.updateOne(
    {
      _id: generationId,
      status: { $in: ['PENDING', 'FAILED', 'COMPLETED', 'PUBLISHED'] },
    },
    { $set: updateFields },
  );
  if (updated.matchedCount === 0) {
    return NextResponse.json(
      { message: 'Generation is not in a claimable state', generationId },
      { status: 409 },
    );
  }

  const coordinator = new GenerationLifecycleCoordinator(getDb());
  const enqueued = await coordinator.enqueue(generationId, {
    requestedBy: identity.userId,
    source: 'ui_generate',
  });

  if (!enqueued.ok) {
    const status =
      enqueued.reason === 'not_found'
        ? 404
        : enqueued.reason === 'published' || enqueued.reason === 'generating'
          ? 409
          : 409;
    return NextResponse.json(
      {
        message:
          enqueued.reason === 'not_found'
            ? 'Generation not found'
            : enqueued.reason === 'published'
              ? 'A published timetable cannot be regenerated'
              : enqueued.reason === 'generating'
                ? 'Generation is already running'
                : 'Generation could not be queued; retry',
        reason: enqueued.reason,
        generationId,
      },
      { status },
    );
  }

  // Every joined HOD in the shared workspace must switch to the generating
  // skeleton immediately, not only after their 2 s fallback poll notices the
  // queued job. The event is generation-scoped, so only staff in this draft's
  // room receive it.
  emitTimetableEvent({
    type: 'GENERATION_STARTED',
    generationId,
    termId: effectiveTermId,
    jobId: enqueued.job._id,
    jobSequence: enqueued.job.jobSequence,
    requestedBy: identity.userId,
  });

  return NextResponse.json(
    {
      ok: true,
      status: 'QUEUED',
      generationId,
      jobId: enqueued.job._id,
      jobSequence: enqueued.job.jobSequence,
      reused: enqueued.reused,
    },
    { status: 202 },
  );
}
