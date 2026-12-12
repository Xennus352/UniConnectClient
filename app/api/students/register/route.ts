import 'server-only';
import { NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { collection, COL } from '@/lib/mongo';
import { UserRow, studentToDto } from '@/lib/academic';
import { getSessionIdentity } from '@/lib/auth';

type Gender = 'MALE' | 'FEMALE';

function normalizeGender(value: unknown): Gender | null {
  const v = String(value ?? '').trim().toUpperCase();
  return v === 'MALE' || v === 'FEMALE' ? v : null;
}

export async function POST(request: Request) {
  // Administrative provisioning (admin UI calls this). Java requires authentication
  // for every endpoint; this one creates accounts, so it must be admin-only.
  const identity = await getSessionIdentity();
  if (!identity) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  }
  if (identity.role !== 'admin' && identity.role !== 'student-affair') {
    return NextResponse.json({ error: 'Admin or Student Affairs only' }, { status: 403 });
  }

  const body = await request.json();
  const {
    email, password, studentName, rollNo,
    majorId, majorCode, semesterId, semesterNo, sectionId, sectionName, termId,
    phoneNo, batchYear, address, gender,
  } = body;

  if (!email || !password || !studentName || !rollNo) {
    return NextResponse.json({ error: 'Missing required fields (email, password, studentName, rollNo)' }, { status: 400 });
  }

  const users = collection<UserRow>(COL.users);
  const normalizedEmail = email.trim().toLowerCase();
  const existing = await users.findOne({ email: normalizedEmail });
  if (existing) {
    return NextResponse.json({ error: 'Email already registered' }, { status: 409 });
  }

  const students = collection<{ _id: string; userId: string; rollNo: string; studentName: string; majorId?: string; majorCode?: string; semesterId?: string; semesterNo?: number; sectionId?: string; sectionName?: string; termId?: string; phoneNo?: string | null; batchYear?: number | null; address?: string | null; gender?: Gender | null; createdAt?: string; updatedAt?: string }>(COL.students);
  const existingStudent = await students.findOne({ rollNo: rollNo.trim() });
  if (existingStudent) {
    return NextResponse.json({ error: 'Roll number already registered' }, { status: 409 });
  }

  // Resolve the canonical codes/numbers of the picked ids so the student list
  // (major / semester / section filters) can be served without extra joins.
  const [major, semester, section] = await Promise.all([
    majorId
      ? collection<{ _id: string; majorCode?: string }>(COL.majors).findOne({ _id: majorId })
      : Promise.resolve(null),
    semesterId
      ? collection<{ _id: string; semesterNo?: number }>(COL.semesters).findOne({ _id: semesterId })
      : Promise.resolve(null),
    sectionId
      ? collection<{ _id: string; sectionName?: string }>(COL.sections).findOne({ _id: sectionId })
      : Promise.resolve(null),
  ]);

  const passwordHash = await bcrypt.hash(password, 10);
  const userId = crypto.randomUUID();

  // Insert into users collection
  await users.insertOne({
    _id: userId,
    email: normalizedEmail,
    passwordHash,
    roleName: 'STUDENT',
    isActive: true,
    registrationStatus: 'APPROVED',
  } as UserRow);

  // Insert into students collection
  const studentId = `student-${crypto.randomUUID()}`;
  const studentDoc = {
    _id: studentId,
    userId,
    rollNo: rollNo.trim(),
    studentName: studentName.trim(),
    majorId: majorId ?? '',
    majorCode: major?.majorCode ?? majorCode ?? '',
    semesterId: semesterId ?? '',
    semesterNo: semester?.semesterNo ?? (Number.isFinite(Number(semesterNo)) ? Number(semesterNo) : 0),
    sectionId: sectionId ?? '',
    sectionName: section?.sectionName ?? sectionName ?? '',
    termId: termId ?? '',
    phoneNo: phoneNo ?? null,
    batchYear: Number.isFinite(Number(batchYear)) ? Number(batchYear) : null,
    address: address ?? null,
    gender: normalizeGender(gender),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await students.insertOne(studentDoc);

  const year = studentDoc.termId
    ? (await collection<{ _id: string; academicYear?: number }>(COL.academicTerms).findOne({ _id: studentDoc.termId }))?.academicYear ?? 0
    : 0;
  const student = studentToDto(studentDoc, normalizedEmail, year);

  return NextResponse.json(student, { status: 201 });
}
