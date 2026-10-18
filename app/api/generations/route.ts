import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, newId } from '@/lib/mongo';
import { unauth, badRequest, notFound } from '@/lib/route-helpers';
import { currentHod, requireHodOrAdmin } from '@/lib/curriculum';
import {
  generationToDto,
  loadStaffNos,
  type GenerationRow,
} from '@/lib/timetable';
import type { GenerationSessionResponse } from '@/components/shared/api';

interface TermRow {
  _id: string;
  academicYear?: number | string | null;
}

/**
 * GenerationSessionResponse[] — newest first.
 *
 * Non-privileged callers only ever see PUBLISHED generations (the old Spring
 * `getAll` rule: drafts are HOD-only).
 */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const termId = new URL(request.url).searchParams.get('termId');
  const privileged = identity.role === 'admin' || (await currentHod(identity)) !== null;

  const filter: Record<string, unknown> = {};
  if (termId) filter.termId = termId;
  if (!privileged) filter.status = 'PUBLISHED';

  const rows = await collection<GenerationRow>(COL.generationSessions)
    .find(filter)
    .sort({ createdAt: -1 })
    .toArray();

  const [staffNos, terms] = await Promise.all([
    loadStaffNos(rows.map((r) => r.generatedByStaffId)),
    collection<TermRow>(COL.academicTerms).find({}).toArray(),
  ]);
  const termMap = new Map(terms.map((t) => [t._id, t]));

  const out: GenerationSessionResponse[] = rows.map((row) =>
    generationToDto(row, staffNos.get(row.generatedByStaffId) ?? '', termMap)
  );
  return NextResponse.json(out);
}

/** Create a PENDING generation session for a term. HOD (or admin) only. */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const termId = typeof body?.termId === 'string' ? body.termId : '';
  if (!termId) return badRequest('termId is required');

  const term = await collection<TermRow>(COL.academicTerms).findOne({ _id: termId });
  if (!term) return notFound('Academic term not found');

  const guard = await requireHodOrAdmin(identity);
  if (!guard.ok) return NextResponse.json({ message: guard.message }, { status: 403 });

  // The generator is the current HOD; for an admin we fall back to their staff
  // record (the old service always had a HOD staff here).
  const generatorId = guard.staff?._id ?? '';
  const staffNos = await loadStaffNos([generatorId]);

  const now = new Date();
  const doc: GenerationRow = {
    _id: newId(),
    termId,
    generatedByStaffId: generatorId,
    status: 'PENDING',
    startedAt: null,
    publishedAt: null,
    finishedAt: null,
    createdAt: now,
    failureReport: null,
  };
  await collection<GenerationRow>(COL.generationSessions).insertOne(doc);
  return NextResponse.json<GenerationSessionResponse>(
    generationToDto(doc, staffNos.get(generatorId) ?? '', new Map([[term._id, term]])),
    { status: 201 }
  );
}
