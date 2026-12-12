import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, notFound } from '@/lib/route-helpers';
import { requireHodOrAdmin } from '@/lib/curriculum';
import { loadSlotTimes, scheduleToDto, type ClassScheduleRow, type GenerationRow } from '@/lib/timetable';
import type { ScheduleResponse } from '@/components/shared/api';
import { scheduleFilterForGeneration } from '@/lib/generation/read-scope';

type Ctx = { params: Promise<{ generationId: string }> };

interface SemesterDoc {
  _id: string;
  semesterNo?: number | null;
}

interface SectionDoc {
  _id: string;
  sectionName?: string | null;
}

/**
 * GET /api/generations/[id]/schedules
 *
 * Return all schedules persisted for the requested generation as
 * `ScheduleResponse` DTOs (the same shape `/api/schedules/published` returns).
 * - Authenticate the user.
 * - Verify the user can access the generation (HOD or admin).
 * - Return only the rows of the generation's current attempt.
 * - Map raw `classSchedules` rows through `scheduleToDto` so the workspace gets
 *   `scheduleId`, `sections[]`, `staffNames[]`, and resolved slot times.
 * - Resolve `semesterNo` / section display names for LMS and ASSIGNMENT rows,
 *   whose stored rows carry a `semesterId`/`sectionId` but no display values.
 * - Handle empty schedules correctly (return []) rather than erroring.
 */
export async function GET(_request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const { generationId } = await params;

  // Verify the generation exists and user has access
  const generation = await collection<GenerationRow>(COL.generationSessions).findOne({
    _id: generationId,
  });
  if (!generation) return notFound('Generation not found');

  const privileged = identity.role === 'admin' || (await requireHodOrAdmin(identity)).ok;
  if (!privileged) {
    // HOD access: only their own generations; admin can see all
    const isHod = (await requireHodOrAdmin(identity)).ok;
    if (!isHod) {
      return NextResponse.json({ message: 'Forbidden' }, { status: 403 });
    }
  }

  const [rows, slots, semesterDocs, sectionDocs] = await Promise.all([
    collection<ClassScheduleRow>(COL.classSchedules)
      .find({ ...scheduleFilterForGeneration(generation), scheduleStatus: { $ne: 'CANCELLED' } })
      .toArray(),
    loadSlotTimes(),
    collection<SemesterDoc>(COL.semesters).find({}).toArray(),
    collection<SectionDoc>(COL.sections).find({}).toArray(),
  ]);

  const semesterNos = new Map(semesterDocs.map((s) => [s._id, s.semesterNo ?? null]));
  const sectionNames = new Map(sectionDocs.map((s) => [s._id, s.sectionName ?? null]));

  const schedules: ScheduleResponse[] = rows
    .map((row) => {
      // Rows written for LMS/ASSIGNMENT fillers store ids rather than display
      // values (`sectionName: "section-A"`, `semesterNo: null`). Resolve them
      // from the reference collections so the workspace groups them into the
      // real semester/section tables instead of a phantom "Semester 0".
      const resolvedSections =
        row.sections?.length
          ? row.sections
          : (row.sectionIds ?? [])
              .map((id) => sectionNames.get(id) ?? null)
              .filter((name): name is string => !!name);
      // Stable order so combined-section labels ("A+B+CT") are identical for
      // every row regardless of `sectionIds` insertion order.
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
    .sort(
      (a, b) =>
        a.semesterNo - b.semesterNo ||
        a.dayOfWeek - b.dayOfWeek ||
        a.startPeriodNo - b.startPeriodNo ||
        a.endPeriodNo - b.endPeriodNo ||
        a.courseCode.localeCompare(b.courseCode),
    );

  return NextResponse.json(schedules);
}
