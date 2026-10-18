import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { unauth } from '@/lib/route-helpers';
import { generationScope } from '@/lib/timetable';

/**
 * GenerationScopeSemester[] — applicable semesters (per the Mid/Final exam type)
 * and their selectable sections. `termId` is accepted for client symmetry but,
 * like the old service, the scope depends only on the exam type's parity.
 */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const examTypeId = new URL(request.url).searchParams.get('examTypeId') ?? undefined;
  const result = await generationScope(examTypeId);
  if (!result.ok) return NextResponse.json({ message: result.message }, { status: 400 });
  return NextResponse.json(result.scope);
}
