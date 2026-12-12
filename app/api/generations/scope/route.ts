import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { generationScope, generationScopeForGeneration, resolveParity } from '@/lib/timetable';

interface GenerationRow {
  _id: string;
  termId: string;
  scope?: Record<string, string[]> | string | null;
  scopeJson?: string | null;
  examTypeId?: string | null;
}

interface TermRow {
  _id: string;
  examTypeId?: string | null;
}

/**
 * GenerationScopeSemester[] — applicable semesters (per the Mid/Final exam type)
 * and their selectable sections. `termId` is accepted for client symmetry but,
 * like the old service, the scope depends only on the exam type's parity.
 *
 * `generationId` returns the scope that generation was actually generated
 * with (its frozen scope), which is the exact source for an existing
 * timetable. When a generation has no persisted scope (a draft never run),
 * the exam type is resolved from the generation's academic term — it never
 * falls through to "all semesters".
 */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const params = new URL(request.url).searchParams;
  const generationId = params.get('generationId');
  if (generationId) {
    const generation = await collection<GenerationRow>(COL.generationSessions).findOne({
      _id: generationId,
    });
    if (!generation) return notFound('Generation not found');

    const term = await collection<TermRow>(COL.academicTerms).findOne({
      _id: generation.termId,
    });
    const effectiveExamTypeId =
      term?.examTypeId ?? params.get('examTypeId') ?? undefined;

    const frozen = await generationScopeForGeneration(generationId);
    if (frozen) {
      if (!effectiveExamTypeId) return NextResponse.json(frozen);
      const parityResult = await resolveParity(effectiveExamTypeId);
      const parityMatches =
        parityResult.ok &&
        (parityResult.parity === null ||
          frozen.every((s) => s.semesterNo % 2 === parityResult.parity));
      if (parityMatches) return NextResponse.json(frozen);
    }

    // No persisted scope (or persisted scope had mismatched parity): resolve
    // from the generation's exam term. Never fall through to generationScope(undefined).
    if (!effectiveExamTypeId) return NextResponse.json([]);

    const result = await generationScope(effectiveExamTypeId);
    if (!result.ok) return NextResponse.json({ message: result.message }, { status: 400 });
    return NextResponse.json(result.scope);
  }

  const examTypeId = params.get('examTypeId') ?? undefined;
  const result = await generationScope(examTypeId);
  if (!result.ok) return NextResponse.json({ message: result.message }, { status: 400 });
  return NextResponse.json(result.scope);
}
