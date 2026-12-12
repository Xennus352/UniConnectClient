import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth } from '@/lib/route-helpers';
import { isStaffRole, getAcademicYearOfTerm, studentToDto } from '@/lib/academic';
import type { StudentRecord } from '@/components/shared/api';

type StudentDoc = {
  _id: string;
  userId: string;
  email?: string | null;
  rollNo: string;
  studentName: string;
  majorCode?: string | null;
  semesterNo?: number | null;
  sectionId?: string | null;
  sectionName?: string | null;
  termId?: string | null;
  gender?: 'MALE' | 'FEMALE' | null;
};

/** StudentRecord[] — lookup students.
 *
 * Students may only look up their own record (by session email). Staff and
 * admin may list all students, or filter by ?email=.
 */
export async function GET(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const url = new URL(request.url);
  const emailParam = url.searchParams.get('email');

  const users = collection<{ _id: string; email: string }>(COL.users);
  const students = collection<StudentDoc>(COL.students);

  let userIdFilter: string | null = null;
  if (emailParam) {
    if (!isStaffRole(identity.role)) {
      // Students can only look up their own email
      if (emailParam.trim().toLowerCase() !== identity.email) {
        return NextResponse.json([]);
      }
    }
    const user = await users.findOne({ email: emailParam.trim().toLowerCase() });
    if (!user) return NextResponse.json([]);
    userIdFilter = user._id;
  } else if (!isStaffRole(identity.role)) {
    const user = await users.findOne({ email: identity.email });
    if (!user) return NextResponse.json([]);
    userIdFilter = user._id;
  }

  const filter: Record<string, unknown> = {};
  if (userIdFilter) filter.userId = userIdFilter;

  const docs = await students.find(filter).toArray();
  const terms = collection<{ _id: string; academicYear?: number }>(COL.academicTerms);
  const out: StudentRecord[] = await Promise.all(
    docs.map(async (d) => {
      const user = await users.findOne({ _id: d.userId });
      const email = user?.email ?? d.email ?? '';
      const year = d.termId
        ? (await terms.findOne({ _id: d.termId }))?.academicYear ?? 0
        : 0;
      return studentToDto(
        {
          ...d,
          majorCode: d.majorCode ?? undefined,
          semesterNo: d.semesterNo ?? undefined,
          sectionId: d.sectionId ?? undefined,
          sectionName: d.sectionName ?? undefined,
          termId: d.termId ?? undefined,
          gender: d.gender ?? undefined,
        },
        email,
        year,
      );
    })
  );
  return NextResponse.json(out);
}
