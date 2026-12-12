import 'server-only';
import { NextResponse } from 'next/server';
import type { Document } from 'mongodb';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, getDb } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';
import type { GenerationDoc } from '@/lib/generation/worker';
import { loadSolverInput, parseGenerationScope } from '@/lib/generation/input-loader';
import { validateCmrForGeneration } from '@/lib/generation/cmr-validation';
import {
  parseScopeBody,
  scopeToMap,
  type SemesterScopeSelection,
} from '@/lib/generation/request-scope';

interface ValidateBody {
  semesters?: SemesterScopeSelection[];
}

type Ctx = { params: Promise<{ generationId: string }> };

/**
 * POST /api/generations/[generationId]/validate
 *
 * Authoritative pre-solver CMR fragmentation validation for a requested scope.
 * Read-only: never writes CMR rows, schedule rows, or generation state.
 *
 * Response: CmrValidationResult (status VALID | WARNING | INVALID).
 */
export async function POST(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { generationId } = await params;

  const guard = await requireHodOrAdmin(identity);
  if (!guard.ok) {
    return NextResponse.json({ message: guard.message }, { status: 403 });
  }

  const body = (await request.json().catch(() => null)) as ValidateBody | null;

  const generations = collection<GenerationDoc & Document>(COL.generationSessions);
  const generation = await generations.findOne({ _id: generationId });
  if (!generation) return notFound('Generation not found');

  const requested = parseScopeBody(body);
  const scope = requested
    ? scopeToMap(requested)
    : parseGenerationScope(generation.scope ?? generation.scopeJson ?? null);

  try {
    const input = await loadSolverInput(getDb(), {
      generationId,
      termId: generation.termId,
      scope,
    });
    const result = validateCmrForGeneration(input);
    return NextResponse.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json(
      { message: `CMR validation failed: ${message}` },
      { status: 500 },
    );
  }
}
