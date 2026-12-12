import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL, newId } from '@/lib/mongo';
import { unauth, badRequest, notFound } from '@/lib/route-helpers';
import { currentHod, requireHodOrAdmin } from '@/lib/curriculum';
import { generateCryptoSeed } from '@/lib/generation/seed';
import {
  generationToDto,
  loadGenerationInitiatorInfos,
  type GenerationRow,
} from '@/lib/timetable';
import type { GenerationSessionResponse } from '@/components/shared/api';

interface TermRow {
  _id: string;
  academicYear?: number | string | null;
  examTypeId?: string | null;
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
    .sort({ updatedAt: -1, createdAt: -1 })
    .toArray();

  // Sort by latest activity timestamp (updatedAt -> finishedAt -> createdAt) so
  // regenerated/updated sessions always rise to the top without altering createdAt.
  const activityTime = (r: GenerationRow): number => {
    const raw = r.updatedAt ?? r.finishedAt ?? r.createdAt;
    if (!raw) return 0;
    const ms = new Date(raw).getTime();
    return Number.isFinite(ms) ? ms : 0;
  };
  rows.sort((a, b) => activityTime(b) - activityTime(a));

  const [initiators, terms] = await Promise.all([
    loadGenerationInitiatorInfos(rows),
    collection<TermRow>(COL.academicTerms).find({}).toArray(),
  ]);
  const termMap = new Map(terms.map((t) => [t._id, t]));

  const out: GenerationSessionResponse[] = rows.map((row) =>
    generationToDto(row, initiators.get(row.generatedByStaffId ?? '') ?? { staffNo: null, staffName: null }, termMap)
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

  // The generator is the current HOD's staff profile id; for an admin it is the
  // admin's own user id (never an empty string or a fabricated staff id).
  const generatorId = guard.staff?._id ?? identity.userId;
  const generatedByRole = guard.staff ? 'hod' : 'admin';
  const initiatorInfo: { staffNo: string | null; staffName: string | null } =
    guard.staff
      ? { staffNo: guard.staff.staffNo, staffName: guard.staff.staffName }
      : { staffNo: null, staffName: identity.name || identity.userId };

  const now = new Date();
  const doc: GenerationRow = {
    _id: newId(),
    termId,
    generatedByStaffId: generatorId,
    generatedByRole,
    status: 'PENDING',
    randomSeed: generateCryptoSeed(),
    startedAt: null,
    publishedAt: null,
    finishedAt: null,
    createdAt: now,
    failureReport: null,
  };
  await collection<GenerationRow>(COL.generationSessions).insertOne(doc);
  return NextResponse.json<GenerationSessionResponse>(
    generationToDto(doc, initiatorInfo, new Map([[term._id, term]])),
    { status: 201 }
  );
}
