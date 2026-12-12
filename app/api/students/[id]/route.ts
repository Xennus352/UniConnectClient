import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, forbidden, badRequest, notFound } from '@/lib/route-helpers';
import { studentToDto, type StudentRow } from '@/lib/academic';

type Ctx = { params: Promise<{ id: string }> };

type Gender = 'MALE' | 'FEMALE';

function normalizeGender(value: unknown): Gender | null | undefined {
  if (value === undefined) return undefined;
  const v = String(value ?? '').trim().toUpperCase();
  if (v === 'MALE' || v === 'FEMALE') return v;
  return null;
}

/**
 * Update one student profile (admin only).
 *
 * The canonical codes/numbers of the picked ids (major / semester / section)
 * are resolved again, so the student list filters stay consistent with the
 * academic setup.
 */
export async function PUT(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin' && identity.role !== 'student-affair') {
    return forbidden('Admin or Student Affairs only');
  }

  const { id: studentId } = await params;
  const students = collection<StudentRow>(COL.students);
  const student = await students.findOne({ _id: studentId });
  if (!student) return notFound('Student not found');

  const body = (await request.json().catch(() => null)) as {
    studentName?: unknown;
    rollNo?: unknown;
    majorId?: unknown;
    semesterId?: unknown;
    sectionId?: unknown;
    termId?: unknown;
    phoneNo?: unknown;
    batchYear?: unknown;
    address?: unknown;
    gender?: unknown;
  } | null;
  if (!body) return badRequest('Invalid request body');

  const update: Record<string, unknown> = { updatedAt: new Date() };

  if (typeof body.studentName === 'string' && body.studentName.trim()) {
    update.studentName = body.studentName.trim();
  }

  if (typeof body.rollNo === 'string' && body.rollNo.trim()) {
    const rollNo = body.rollNo.trim();
    const duplicate = await students.findOne({ rollNo, _id: { $ne: studentId } });
    if (duplicate) return badRequest('Roll number is already in use');
    update.rollNo = rollNo;
  }

  if (body.majorId !== undefined) {
    const majorId = typeof body.majorId === 'string' ? body.majorId : '';
    if (majorId) {
      const major = await collection<{ _id: string; majorCode?: string }>(COL.majors).findOne({ _id: majorId });
      if (!major) return badRequest('Major not found');
      update.majorId = majorId;
      update.majorCode = major.majorCode ?? '';
    } else {
      update.majorId = '';
      update.majorCode = '';
    }
  }

  if (body.semesterId !== undefined) {
    const semesterId = typeof body.semesterId === 'string' ? body.semesterId : '';
    if (semesterId) {
      const semester = await collection<{ _id: string; semesterNo?: number }>(COL.semesters).findOne({ _id: semesterId });
      if (!semester) return badRequest('Semester not found');
      update.semesterId = semesterId;
      update.semesterNo = semester.semesterNo ?? 0;
    } else {
      update.semesterId = '';
      update.semesterNo = 0;
    }
  }

  if (body.sectionId !== undefined) {
    const sectionId = typeof body.sectionId === 'string' ? body.sectionId : '';
    if (sectionId) {
      const section = await collection<{ _id: string; sectionName?: string }>(COL.sections).findOne({ _id: sectionId });
      if (!section) return badRequest('Section not found');
      update.sectionId = sectionId;
      update.sectionName = section.sectionName ?? '';
    } else {
      update.sectionId = '';
      update.sectionName = '';
    }
  }

  if (body.termId !== undefined) {
    update.termId = typeof body.termId === 'string' ? body.termId : '';
  }

  if (body.phoneNo !== undefined) {
    update.phoneNo = typeof body.phoneNo === 'string' && body.phoneNo.trim() ? body.phoneNo.trim() : null;
  }

  if (body.address !== undefined) {
    update.address = typeof body.address === 'string' && body.address.trim() ? body.address.trim() : null;
  }

  if (body.batchYear !== undefined) {
    const year = Number(body.batchYear);
    update.batchYear = Number.isFinite(year) && year > 0 ? year : null;
  }

  const gender = normalizeGender(body.gender);
  if (gender !== undefined) update.gender = gender;

  await students.updateOne({ _id: studentId }, { $set: update });
  const updated = await students.findOne({ _id: studentId });
  if (!updated) return notFound('Student not found');

  const user = await collection<{ _id: string; email?: string }>(COL.users).findOne({ _id: updated.userId });
  const email = user?.email ?? '';
  const year = updated.termId
    ? (await collection<{ _id: string; academicYear?: number }>(COL.academicTerms).findOne({ _id: updated.termId }))?.academicYear ?? 0
    : 0;

  return NextResponse.json(studentToDto(updated, email, year));
}
