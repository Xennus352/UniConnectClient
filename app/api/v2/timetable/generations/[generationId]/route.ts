import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { ensureV2Indexes, v2Collection } from '@/lib/timetable-v2/db';
import {
  V2_COL,
  type V2GenerationSession,
  type V2NoveltyReservation,
  type V2ScheduledSession,
} from '@/lib/timetable-v2/types';

type Ctx = { params: Promise<{ generationId: string }> };

export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const { generationId } = await params;

  const [generation, schedules] = await Promise.all([
    v2Collection<V2GenerationSession>(V2_COL.generationSessions).findOne({ generationId }),
    v2Collection<V2ScheduledSession>(V2_COL.generatedSchedules)
      .find({ generationId })
      .sort({ dayOfWeek: 1, startPeriodNo: 1, courseCode: 1 })
      .toArray(),
  ]);

  if (!generation) {
    return NextResponse.json({ message: 'V2 generation not found' }, { status: 404 });
  }

  return NextResponse.json({ generation, schedules });
}

export async function DELETE(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  if (identity.role !== 'admin') return NextResponse.json({ message: 'Admin only' }, { status: 403 });

  await ensureV2Indexes();
  const { generationId } = await params;

  await Promise.all([
    v2Collection<V2GenerationSession>(V2_COL.generationSessions).deleteOne({ generationId }),
    v2Collection<V2ScheduledSession>(V2_COL.generatedSchedules).deleteMany({ generationId }),
    v2Collection<V2NoveltyReservation>(V2_COL.noveltyReservations).deleteMany({ generationId }),
  ]);

  return new NextResponse(null, { status: 204 });
}
