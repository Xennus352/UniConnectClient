import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, badRequest } from '@/lib/route-helpers';
import { loadSlotTimes, scheduleToDto, type ClassScheduleRow } from '@/lib/timetable';
import type { ScheduleResponse } from '@/components/shared/api';
import { scheduleFilterForGeneration } from '@/lib/generation/read-scope';

interface GenerationRow {
  _id: string;
  generationAttemptId?: string | null;
  /** Present while an in-place re-solve of the published timetable runs: the
   *  previous attempt stays live for readers until the atomic cutover. */
  republishPreviousAttemptId?: string | null;
  status?: string | null;
}

interface SemesterDoc {
  _id: string;
  semesterNo?: number | null;
}

interface SectionDoc {
  _id: string;
  sectionName?: string | null;
}

/**
 * ScheduleResponse[] — the "normal" view: only the schedules of the term's
 * latest PUBLISHED generation, restricted to that generation's active attempt.
 *
 * Combined deliveries are stored as `sectionIds` (e.g. ["section-A",
 * "section-B"]) with a display label such as "A+B". They must be returned as
 * the real participating sections, not as one pseudo-section "A+B", otherwise
 * Section A's timetable would omit every course it shares with Section B.
 * This mirrors GET /api/generations/[generationId]/schedules.
 */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const termId = new URL(request.url).searchParams.get('termId');
  if (!termId) return badRequest('termId is required');

  const published = await collection<GenerationRow>(COL.generationSessions).findOne(
    {
      termId,
      $or: [
        { status: 'PUBLISHED' },
        { status: 'GENERATING', republishPreviousAttemptId: { $type: 'string' } },
      ],
    },
    { sort: { createdAt: -1 } },
  );
  if (!published) return NextResponse.json([]);

  const [rows, slots, semesterDocs, sectionDocs] = await Promise.all([
    collection<ClassScheduleRow>(COL.classSchedules)
      .find({
        ...scheduleFilterForGeneration(published),
        scheduleStatus: { $ne: 'CANCELLED' },
      })
      .toArray(),
    loadSlotTimes(),
    collection<SemesterDoc>(COL.semesters).find({}).toArray(),
    collection<SectionDoc>(COL.sections).find({}).toArray(),
  ]);

  const semesterNos = new Map(semesterDocs.map((s) => [s._id, s.semesterNo ?? null]));
  const sectionNames = new Map(sectionDocs.map((s) => [s._id, s.sectionName ?? null]));

  const out: ScheduleResponse[] = rows
    .map((row) => {
      const resolvedSections = row.sections?.length
        ? row.sections
        : (row.sectionIds ?? [])
            .map((id) => sectionNames.get(id) ?? null)
            .filter((name): name is string => !!name);
      resolvedSections.sort((a, b) => a.localeCompare(b));
      const storedName = row.sectionName ?? '';
      const sectionName =
        storedName.startsWith('section-') && resolvedSections.length > 0
          ? resolvedSections.join(' + ')
          : row.sectionName;
      const semesterNo =
        row.semesterNo ??
        (row.semesterId ? semesterNos.get(row.semesterId) : undefined) ??
        undefined;

      return scheduleToDto(
        {
          ...row,
          sections: resolvedSections.length > 0 ? resolvedSections : row.sections,
          sectionName,
          semesterNo,
        },
        slots,
      );
    })
    .sort((a, b) => a.dayOfWeek - b.dayOfWeek || a.startPeriodNo - b.startPeriodNo);
  return NextResponse.json(out);
}
