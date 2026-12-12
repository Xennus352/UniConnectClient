import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import { currentHod } from '@/lib/curriculum';
import { generationToDto, loadGenerationInitiatorInfo, type GenerationRow } from '@/lib/timetable';
import type { GenerationManageResponse, GenerationSessionResponse } from '@/components/shared/api';

interface TermRow {
  _id: string;
  academicYear?: number | string | null;
  examTypeId?: string | null;
}

interface LobbyRow {
  termId: string;
  status: string;
  generationId?: string | null;
}

/**
 * Server-side management authorization + current draft for the generation
 * workspace. `canManage` is derived from an active HOD assignment (admins are
 * always allowed), never from a frontend flag. Port of `getManagementContext`.
 *
 * The draft is the generation of the term's GENERATING lobby — lobbies are the
 * collaborative phase (not yet ported), so this is null until then.
 */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const termId = new URL(request.url).searchParams.get('termId') ?? undefined;
  const privileged = identity.role === 'admin' || (await currentHod(identity)) !== null;
  if (!privileged) {
    return NextResponse.json<GenerationManageResponse>({
      isHod: false,
      canManage: false,
      generation: null,
    });
  }

  let draft: GenerationSessionResponse | null = null;
  if (termId) {
    const lobby = await collection<LobbyRow>(COL.timetableLobbies).findOne({
      termId,
      status: 'GENERATING',
    });
    if (lobby?.generationId) {
      const generation = await collection<GenerationRow>(COL.generationSessions).findOne({
        _id: lobby.generationId,
      });
      if (generation && generation.status !== 'PUBLISHED') {
        const [initiatorInfo, terms] = await Promise.all([
          loadGenerationInitiatorInfo(generation),
          collection<TermRow>(COL.academicTerms).find({}).toArray(),
        ]);
        draft = generationToDto(
          generation,
          initiatorInfo,
          new Map(terms.map((t) => [t._id, t as TermRow]))
        );
      }
    }
  }

  return NextResponse.json<GenerationManageResponse>({
    isHod: true,
    canManage: true,
    generation: draft,
  });
}
