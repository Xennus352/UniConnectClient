import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { unauth, badRequest, forbidden } from '@/lib/route-helpers';
import { currentStaff } from '@/lib/academic';
import { buildRollCallHistory, listPublishedSchedules, scheduleSectionNames } from '@/lib/attendance';

/**
 * The attendance history of one logical cohort.
 *
 * `?courseCode=&semesterNo=&sectionName=&fromDate=&toDate=&termId=&scope=all`
 *   → { schedule, sessions[], students[] }
 *
 * Every published schedule of that cohort is resolved (a combined "A+B"
 * delivery counts for both sections), so the history shows the real classes
 * the cohort actually had. `termId` scopes the lookup to one academic term and
 * `scope=all` (admin only) spans the published timetables of every term —
 * both are used by the admin view, which lists all terms.
 */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role === 'student') return forbidden('Not allowed');

  const url = new URL(request.url);
  const courseCode = (url.searchParams.get('courseCode') ?? '').trim();
  const semesterNo = Number(url.searchParams.get('semesterNo'));
  const sectionName = (url.searchParams.get('sectionName') ?? '').trim();
  const fromDate = (url.searchParams.get('fromDate') ?? '').trim();
  const toDate = (url.searchParams.get('toDate') ?? '').trim();
  const termId = (url.searchParams.get('termId') ?? '').trim();
  const scopeAll = url.searchParams.get('scope') === 'all';
  if (scopeAll && identity.role !== 'admin') {
    return forbidden('Only administrators can read every term');
  }

  if (!courseCode) return badRequest('courseCode is required');
  if (!Number.isFinite(semesterNo)) return badRequest('semesterNo is required');
  if (!fromDate || !toDate) return badRequest('fromDate and toDate are required');

  // Staff may only read the history of a class they teach.
  const staff = await currentStaff(identity);
  if (staff) {
    const schedules = await listPublishedSchedules({ courseCode });
    const mine = schedules.filter(
      (s) => (s.semesterNo ?? null) === semesterNo && scheduleSectionNames(s).includes(sectionName)
    );
    const taught = mine.filter((s) => (s.staffIds ?? []).includes(staff._id));
    if (mine.length > 0 && taught.length === 0) {
      return forbidden('You do not teach this class');
    }
  }

  const history = await buildRollCallHistory(courseCode, semesterNo, sectionName, fromDate, toDate, {
    termId: termId || null,
    allTerms: scopeAll,
  });
  if (!history) return NextResponse.json({ error: 'No published schedule for this cohort' }, { status: 404 });
  return NextResponse.json(history);
}
