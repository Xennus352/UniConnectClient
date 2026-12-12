import 'server-only';
import { NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import * as XLSX from 'xlsx-js-style';
import { collection, COL } from '@/lib/mongo';
import { getSessionIdentity } from '@/lib/auth';
import type { UserRow } from '@/lib/academic';

const DEFAULT_IMPORT_PASSWORD = 'ucstgo@2026';

type Gender = 'MALE' | 'FEMALE';

interface MajorDoc {
  _id: string;
  majorCode?: string;
  majorName?: string;
}

interface SemesterDoc {
  _id: string;
  semesterNo?: number;
  termId?: string;
}

interface SectionDoc {
  _id: string;
  sectionName?: string;
}

interface TermDoc {
  _id: string;
  termName?: string;
  academicYear?: number;
  isActive?: boolean;
}

interface StudentDoc {
  _id: string;
  userId: string;
  rollNo: string;
  studentName: string;
  majorId: string;
  majorCode: string;
  semesterId: string;
  semesterNo: number;
  sectionId: string;
  sectionName: string;
  termId: string;
  phoneNo: string | null;
  batchYear: number | null;
  address: string | null;
  gender: Gender | null;
  createdAt: string;
  updatedAt: string;
}

function normalizeHeader(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[_\-./()]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function cellStr(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  return String(raw).trim();
}

function parseGender(raw: string): Gender | null {
  const v = raw.trim().toUpperCase();
  if (!v) return null;
  if (v === 'MALE' || v === 'M' || v === 'ကျား') return 'MALE';
  if (v === 'FEMALE' || v === 'F' || v === 'မ') return 'FEMALE';
  return null;
}

function parseSemesterNo(raw: string): number | null {
  const cleaned = raw.trim();
  if (!cleaned) return null;
  const m = cleaned.match(/\d+/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function normalizeSectionKey(raw: string): string {
  return raw
    .trim()
    .replace(/^section\s*/i, '')
    .replace(/^sec\.?\s*/i, '')
    .trim()
    .toUpperCase();
}

function findColumnIndex(headers: string[], aliases: string[]): number {
  for (const alias of aliases) {
    const idx = headers.indexOf(alias);
    if (idx !== -1) return idx;
  }
  for (const alias of aliases) {
    const idx = headers.findIndex((h) => h.includes(alias));
    if (idx !== -1) return idx;
  }
  return -1;
}

export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) {
    return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  }
  if (identity.role !== 'admin' && identity.role !== 'student-affair') {
    return NextResponse.json(
      { message: 'Only Admin or Student Affairs can import students' },
      { status: 403 },
    );
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json({ message: 'Expected multipart/form-data with an Excel file' }, { status: 400 });
  }

  const file = formData.get('file');
  if (!(file instanceof File)) {
    return NextResponse.json({ message: 'No Excel file uploaded' }, { status: 400 });
  }

  let rows: unknown[][];
  try {
    const buf = Buffer.from(await file.arrayBuffer());
    const wb = XLSX.read(buf, { type: 'buffer' });
    const sheetName = wb.SheetNames[0];
    if (!sheetName) {
      return NextResponse.json({ message: 'Workbook contains no sheets' }, { status: 400 });
    }
    const sheet = wb.Sheets[sheetName];
    rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
  } catch {
    return NextResponse.json({ message: 'Could not read Excel file. Please upload a valid .xlsx or .xls file.' }, { status: 400 });
  }

  if (rows.length < 2) {
    return NextResponse.json({ created: 0, errors: [] });
  }

  const headers = (rows[0] ?? []).map(normalizeHeader);
  const colEmail = findColumnIndex(headers, ['email', 'email address', 'အီးမေးလ်']);
  const colPassword = findColumnIndex(headers, ['password', 'စကားဝှက်']);
  const colName = findColumnIndex(headers, ['student name', 'full name', 'name', 'ကျောင်းသားအမည်', 'အမည်']);
  const colRoll = findColumnIndex(headers, ['roll no', 'roll number', 'roll', 'student id', 'ခုံအမှတ်']);
  const colMajor = findColumnIndex(headers, ['major code', 'major name', 'major', 'အထူးပြုဘာသာ']);
  const colSemester = findColumnIndex(headers, ['semester no', 'semester', 'sem', 'စာသင်နှစ်ဝက်']);
  const colSection = findColumnIndex(headers, ['section name', 'section', 'sec', 'အခန်း']);
  const colTerm = findColumnIndex(headers, ['academic term', 'term name', 'term', 'academic year', 'ပညာသင်နှစ်']);
  const colGender = findColumnIndex(headers, ['gender', 'sex', 'ကျား မ', 'ကျား/မ']);
  const colPhone = findColumnIndex(headers, ['phone no', 'phone number', 'phone', 'ဖုန်းနံပါတ်']);
  const colBatch = findColumnIndex(headers, ['batch year', 'batch', 'ဝင်ခွင့်နှစ်']);
  const colAddress = findColumnIndex(headers, ['address', 'လိပ်စာ']);

  if (colEmail === -1 || colName === -1 || colRoll === -1) {
    return NextResponse.json(
      {
        message:
          'Missing required columns. Excel must include: Student Name, Roll No, and Email (download the sample template for the exact structure).',
      },
      { status: 400 },
    );
  }

  const [existingUsers, existingStudents, majors, semesters, sections, terms] = await Promise.all([
    collection<UserRow>(COL.users).find({}, { projection: { email: 1 } }).toArray(),
    collection<StudentDoc>(COL.students).find({}, { projection: { rollNo: 1 } }).toArray(),
    collection<MajorDoc>(COL.majors).find({}).toArray(),
    collection<SemesterDoc>(COL.semesters).find({}).toArray(),
    collection<SectionDoc>(COL.sections).find({}).toArray(),
    collection<TermDoc>(COL.academicTerms).find({}).toArray(),
  ]);

  const seenEmails = new Set(existingUsers.map((u) => String(u.email ?? '').trim().toLowerCase()).filter(Boolean));
  const seenRolls = new Set(existingStudents.map((s) => String(s.rollNo ?? '').trim().toLowerCase()).filter(Boolean));

  const majorByKey = new Map<string, MajorDoc>();
  for (const m of majors) {
    if (m.majorCode) majorByKey.set(m.majorCode.trim().toLowerCase(), m);
    if (m.majorName) majorByKey.set(m.majorName.trim().toLowerCase(), m);
    majorByKey.set(m._id.trim().toLowerCase(), m);
  }

  const sectionByKey = new Map<string, SectionDoc>();
  for (const sec of sections) {
    if (sec.sectionName) {
      sectionByKey.set(sec.sectionName.trim().toUpperCase(), sec);
      sectionByKey.set(normalizeSectionKey(sec.sectionName), sec);
    }
    sectionByKey.set(sec._id.trim().toUpperCase(), sec);
  }

  const defaultTerm =
    terms.find((t) => t.isActive && !String(t.termName ?? '').toLowerCase().includes('exam')) ??
    terms.find((t) => t.isActive) ??
    terms[0] ??
    null;

  const resolveTerm = (raw: string): TermDoc | null => {
    const key = raw.trim().toLowerCase();
    if (!key) return defaultTerm;
    return (
      terms.find((t) => t._id.toLowerCase() === key) ??
      terms.find((t) => String(t.termName ?? '').trim().toLowerCase() === key) ??
      terms.find((t) => String(t.academicYear ?? '') === key) ??
      null
    );
  };

  const resolveSemester = (semNo: number, termId: string): SemesterDoc | null => {
    return (
      semesters.find((s) => s.semesterNo === semNo && s.termId === termId) ??
      semesters.find((s) => s.semesterNo === semNo) ??
      null
    );
  };

  const passwordHashCache = new Map<string, string>();
  const hashPassword = async (plain: string): Promise<string> => {
    const cached = passwordHashCache.get(plain);
    if (cached) return cached;
    const h = await bcrypt.hash(plain, 10);
    passwordHashCache.set(plain, h);
    return h;
  };

  const usersCol = collection<UserRow>(COL.users);
  const studentsCol = collection<StudentDoc>(COL.students);

  const errors: Array<{ row: number; message: string }> = [];
  let created = 0;

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i] ?? [];
    const excelRowNum = i + 1;
    const hasAnyValue = row.some((c) => cellStr(c) !== '');
    if (!hasAnyValue) continue;

    const studentName = cellStr(row[colName]);
    const rollNo = cellStr(row[colRoll]);
    const email = cellStr(row[colEmail]).toLowerCase();
    const rawPassword = colPassword !== -1 ? cellStr(row[colPassword]) : '';
    const password = rawPassword || DEFAULT_IMPORT_PASSWORD;
    const rawMajor = colMajor !== -1 ? cellStr(row[colMajor]) : '';
    const rawSemester = colSemester !== -1 ? cellStr(row[colSemester]) : '';
    const rawSection = colSection !== -1 ? cellStr(row[colSection]) : '';
    const rawTerm = colTerm !== -1 ? cellStr(row[colTerm]) : '';
    const rawGender = colGender !== -1 ? cellStr(row[colGender]) : '';
    const phoneNo = colPhone !== -1 ? cellStr(row[colPhone]) || null : null;
    const rawBatch = colBatch !== -1 ? cellStr(row[colBatch]) : '';
    const address = colAddress !== -1 ? cellStr(row[colAddress]) || null : null;

    if (!studentName) {
      errors.push({ row: excelRowNum, message: 'Student Name is required' });
      continue;
    }
    if (!rollNo) {
      errors.push({ row: excelRowNum, message: 'Roll No is required' });
      continue;
    }
    if (!email || !email.includes('@')) {
      errors.push({ row: excelRowNum, message: 'Valid Email is required' });
      continue;
    }
    if (seenEmails.has(email)) {
      errors.push({ row: excelRowNum, message: `Email "${email}" is already registered` });
      continue;
    }
    if (seenRolls.has(rollNo.toLowerCase())) {
      errors.push({ row: excelRowNum, message: `Roll No "${rollNo}" is already registered` });
      continue;
    }

    let majorDoc: MajorDoc | null = null;
    if (rawMajor) {
      majorDoc = majorByKey.get(rawMajor.toLowerCase()) ?? null;
      if (!majorDoc) {
        errors.push({ row: excelRowNum, message: `Unknown Major "${rawMajor}"` });
        continue;
      }
    }

    const termDoc = resolveTerm(rawTerm);
    if (rawTerm && !termDoc) {
      errors.push({ row: excelRowNum, message: `Unknown Term "${rawTerm}"` });
      continue;
    }

    let semesterDoc: SemesterDoc | null = null;
    let semesterNo = 0;
    if (rawSemester) {
      const parsedSem = parseSemesterNo(rawSemester);
      if (parsedSem === null) {
        errors.push({ row: excelRowNum, message: `Invalid Semester "${rawSemester}"` });
        continue;
      }
      semesterNo = parsedSem;
      semesterDoc = resolveSemester(parsedSem, termDoc?._id ?? '');
    }

    let sectionDoc: SectionDoc | null = null;
    if (rawSection) {
      sectionDoc =
        sectionByKey.get(rawSection.toUpperCase()) ??
        sectionByKey.get(normalizeSectionKey(rawSection)) ??
        null;
      if (!sectionDoc) {
        errors.push({ row: excelRowNum, message: `Unknown Section "${rawSection}"` });
        continue;
      }
    }

    let gender: Gender | null = null;
    if (rawGender) {
      gender = parseGender(rawGender);
      if (!gender) {
        errors.push({ row: excelRowNum, message: `Invalid Gender "${rawGender}" (use MALE or FEMALE)` });
        continue;
      }
    }

    let batchYear: number | null = null;
    if (rawBatch) {
      const parsedBatch = Number(rawBatch);
      if (!Number.isInteger(parsedBatch) || parsedBatch < 1990 || parsedBatch > 2100) {
        errors.push({ row: excelRowNum, message: `Invalid Batch Year "${rawBatch}"` });
        continue;
      }
      batchYear = parsedBatch;
    }

    try {
      const passwordHash = await hashPassword(password);
      const userId = crypto.randomUUID();
      const nowIso = new Date().toISOString();

      await usersCol.insertOne({
        _id: userId,
        email,
        passwordHash,
        roleName: 'STUDENT',
        isActive: true,
        registrationStatus: 'APPROVED',
        createdAt: new Date(),
      } as UserRow);

      await studentsCol.insertOne({
        _id: `student-${crypto.randomUUID()}`,
        userId,
        rollNo,
        studentName,
        majorId: majorDoc?._id ?? '',
        majorCode: majorDoc?.majorCode ?? rawMajor,
        semesterId: semesterDoc?._id ?? '',
        semesterNo: semesterDoc?.semesterNo ?? semesterNo,
        sectionId: sectionDoc?._id ?? '',
        sectionName: sectionDoc?.sectionName ?? rawSection,
        termId: termDoc?._id ?? '',
        phoneNo,
        batchYear,
        address,
        gender,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      seenEmails.add(email);
      seenRolls.add(rollNo.toLowerCase());
      created += 1;
    } catch (err) {
      errors.push({
        row: excelRowNum,
        message: err instanceof Error ? err.message : 'Failed to insert student',
      });
    }
  }

  return NextResponse.json({ created, errors });
}
