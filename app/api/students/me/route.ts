import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { unauth, notFound } from '@/lib/route-helpers';
import { getStudentByEmail, studentToDto, getAcademicYearOfTerm } from '@/lib/academic';

/** Student profile of the signed-in user. */
export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  // Only students can access this; staff/admins get 404 or are handled by /api/users/me
  if (identity.role !== 'student') return notFound('Not a student');

  const student = await getStudentByEmail(identity.email);
  if (!student) return notFound('No student profile found for the current user');

  const academicYear = await getAcademicYearOfTerm(student.termId);
  return NextResponse.json(studentToDto(student, identity.email, academicYear));
}