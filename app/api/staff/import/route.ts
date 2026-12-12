import 'server-only';
import { NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import * as XLSX from 'xlsx-js-style';
import { collection, COL } from '@/lib/mongo';
import { getSessionIdentity } from '@/lib/auth';
import type { StaffRow, UserRow } from '@/lib/academic';

const DEFAULT_IMPORT_PASSWORD = 'ucstgo@2026';

type StaffImportType = 'LECTURER' | 'STUDENT_AFFAIRS' | 'FINANCE' | 'ADMINISTRATIVE';

interface OrgUnitDoc {
  _id: string;
  unitCode?: string;
  unitName?: string;
  unitType?: string;
}

const TYPE_CONFIG: Record<
  StaffImportType,
  { primaryPosition: string; defaultUnitCode: string | null; defaultUnitNameHint: string | null }
> = {
  LECTURER: {
    primaryPosition: 'LECTURER',
    defaultUnitCode: null,
    defaultUnitNameHint: null,
  },
  STUDENT_AFFAIRS: {
    primaryPosition: 'STUDENT_AFFAIRS_OFFICER',
    defaultUnitCode: 'STUDENT_AFFAIRS',
    defaultUnitNameHint: 'student affair',
  },
  FINANCE: {
    primaryPosition: 'FINANCE_OFFICER',
    defaultUnitCode: 'FINANCE',
    defaultUnitNameHint: 'finance',
  },
  ADMINISTRATIVE: {
    primaryPosition: 'ADMINISTRATIVE_OFFICER',
    defaultUnitCode: 'ADMIN',
    defaultUnitNameHint: 'admin',
  },
};

const VALID_EXTRA_POSITIONS: Record<string, string> = {
  HOD: 'HOD',
  'HEAD OF DEPARTMENT': 'HOD',
  JUNIOR_CLERK: 'JUNIOR_CLERK',
  'JUNIOR CLERK': 'JUNIOR_CLERK',
  SENIOR_CLERK: 'SENIOR_CLERK',
  'SENIOR CLERK': 'SENIOR_CLERK',
  RECTOR: 'RECTOR',
  PRO_RECTOR: 'PRO_RECTOR',
  'PRO RECTOR': 'PRO_RECTOR',
  LECTURER: 'LECTURER',
  STUDENT_AFFAIRS_OFFICER: 'STUDENT_AFFAIRS_OFFICER',
  FINANCE_OFFICER: 'FINANCE_OFFICER',
  ADMINISTRATIVE_OFFICER: 'ADMINISTRATIVE_OFFICER',
};

function normalizeType(raw: string | null): StaffImportType | null {
  const v = String(raw ?? '').trim().toUpperCase();
  if (v === 'LECTURER' || v === 'LECTURERS') return 'LECTURER';
  if (v === 'STUDENT_AFFAIRS' || v === 'STUDENT-AFFAIRS') return 'STUDENT_AFFAIRS';
  if (v === 'FINANCE') return 'FINANCE';
  if (v === 'ADMINISTRATIVE' || v === 'ADMINISTRATIVE_OFFICER' || v === 'ADMINISTRATIVE-OFFICERS') {
    return 'ADMINISTRATIVE';
  }
  return null;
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

function parseExcelDate(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 20000 && raw < 80000) {
    // Excel serial date (days since 1899-12-30)
    const utcMs = Math.round((raw - 25569) * 86400 * 1000);
    const d = new Date(utcMs);
    if (!Number.isNaN(d.getTime())) {
      return d.toISOString().slice(0, 10);
    }
  }
  const str = String(raw).trim();
  return str || null;
}

function parsePositions(raw: string, isHodCol: boolean): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (isHodCol) {
    const upper = trimmed.toUpperCase();
    if (['YES', 'TRUE', '1', 'Y', 'HOD', 'ဟုတ်'].includes(upper)) return ['HOD'];
    return [];
  }
  const parts = trimmed.split(/[,;/]+/).map((p) => p.trim()).filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    const upper = part.toUpperCase().replace(/\s+/g, ' ');
    const mapped = VALID_EXTRA_POSITIONS[upper] ?? VALID_EXTRA_POSITIONS[upper.replace(/\s+/g, '_')];
    if (mapped) out.push(mapped);
  }
  return out;
}

export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) {
    return NextResponse.json({ message: 'Authentication required' }, { status: 401 });
  }
  if (identity.role !== 'admin' && identity.role !== 'student-affair') {
    return NextResponse.json(
      { message: 'Only Admin or Student Affairs can import staff accounts' },
      { status: 403 },
    );
  }

  const url = new URL(request.url);
  const staffType = normalizeType(url.searchParams.get('type'));
  if (!staffType) {
    return NextResponse.json(
      { message: 'Invalid or missing staff import type (expected LECTURER, STUDENT_AFFAIRS, FINANCE, or ADMINISTRATIVE)' },
      { status: 400 },
    );
  }
  const cfg = TYPE_CONFIG[staffType];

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
  const colName = findColumnIndex(headers, [
    'staff name',
    'lecturer name',
    'full name',
    'name',
    'ဆရာအမည်',
    'ဝန်ထမ်းအမည်',
    'အမည်',
  ]);
  const colStaffNo = findColumnIndex(headers, ['staff no', 'staff id', 'employee id', 'ဝန်ထမ်းအမှတ်']);
  const colUnit = findColumnIndex(headers, [
    'department',
    'faculty',
    'unit name',
    'unit code',
    'unit',
    'ဌာန',
    'မဟာဌာန',
  ]);
  const colPositions = findColumnIndex(headers, [
    'additional position',
    'positions',
    'position',
    'role',
    'ရာထူး',
  ]);
  const colHod = findColumnIndex(headers, ['is hod', 'hod', 'ဌာနမှူး']);
  const colPhone = findColumnIndex(headers, ['phone no', 'phone number', 'phone', 'ဖုန်းနံပါတ်']);
  const colJoinedAt = findColumnIndex(headers, ['joined at', 'join date', 'joined date', 'စတင်ဝင်ရောက်သည့်နေ့']);
  const colBatch = findColumnIndex(headers, ['batch year', 'batch']);
  const colAddress = findColumnIndex(headers, ['address', 'လိပ်စာ']);

  if (colEmail === -1 || colName === -1) {
    return NextResponse.json(
      {
        message:
          'Missing required columns. Excel must include: Staff Name (or Lecturer Name) and Email (download the sample template for the exact structure).',
      },
      { status: 400 },
    );
  }

  const [existingUsers, existingStaff, units] = await Promise.all([
    collection<UserRow>(COL.users).find({}, { projection: { email: 1 } }).toArray(),
    collection<StaffRow>(COL.staff).find({}, { projection: { staffNo: 1 } }).toArray(),
    collection<OrgUnitDoc>(COL.organizationalUnits).find({}).toArray(),
  ]);

  const seenEmails = new Set(existingUsers.map((u) => String(u.email ?? '').trim().toLowerCase()).filter(Boolean));
  const seenStaffNos = new Set(existingStaff.map((s) => String(s.staffNo ?? '').trim().toUpperCase()).filter(Boolean));

  let maxStaffNum = 0;
  for (const s of existingStaff) {
    const m = typeof s.staffNo === 'string' ? s.staffNo.match(/(\d+)$/) : null;
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxStaffNum) maxStaffNum = n;
    }
  }
  const nextStaffNo = (): string => {
    while (true) {
      maxStaffNum += 1;
      const candidate = `STF${String(maxStaffNum).padStart(4, '0')}`;
      if (!seenStaffNos.has(candidate)) return candidate;
    }
  };

  const defaultUnit =
    (cfg.defaultUnitCode
      ? units.find((u) => String(u.unitCode ?? '').trim().toUpperCase() === cfg.defaultUnitCode)
      : undefined) ??
    (cfg.defaultUnitNameHint
      ? units.find((u) => String(u.unitName ?? '').toLowerCase().includes(cfg.defaultUnitNameHint!))
      : undefined) ??
    null;

  const resolveUnit = (raw: string): OrgUnitDoc | null => {
    const key = raw.trim().toLowerCase();
    if (!key) return defaultUnit;
    return (
      units.find((u) => String(u.unitCode ?? '').trim().toLowerCase() === key) ??
      units.find((u) => String(u.unitName ?? '').trim().toLowerCase() === key) ??
      units.find((u) => u._id.trim().toLowerCase() === key) ??
      units.find((u) => String(u.unitName ?? '').toLowerCase().includes(key)) ??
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
  const staffCol = collection<StaffRow>(COL.staff);

  const errors: Array<{ row: number; message: string }> = [];
  let created = 0;

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i] ?? [];
    const excelRowNum = i + 1;
    const hasAnyValue = row.some((c) => cellStr(c) !== '');
    if (!hasAnyValue) continue;

    const staffName = cellStr(row[colName]);
    const email = cellStr(row[colEmail]).toLowerCase();
    const rawPassword = colPassword !== -1 ? cellStr(row[colPassword]) : '';
    const password = rawPassword || DEFAULT_IMPORT_PASSWORD;
    const requestedStaffNo = colStaffNo !== -1 ? cellStr(row[colStaffNo]).toUpperCase() : '';
    const rawUnit = colUnit !== -1 ? cellStr(row[colUnit]) : '';
    const rawPositions = colPositions !== -1 ? cellStr(row[colPositions]) : '';
    const rawHod = colHod !== -1 ? cellStr(row[colHod]) : '';
    const phoneNo = colPhone !== -1 ? cellStr(row[colPhone]) || null : null;
    const joinedAt = colJoinedAt !== -1 ? parseExcelDate(row[colJoinedAt]) : null;
    const rawBatch = colBatch !== -1 ? cellStr(row[colBatch]) : '';
    const address = colAddress !== -1 ? cellStr(row[colAddress]) || null : null;

    if (!staffName) {
      errors.push({ row: excelRowNum, message: 'Staff Name is required' });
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
    if (requestedStaffNo && seenStaffNos.has(requestedStaffNo)) {
      errors.push({ row: excelRowNum, message: `Staff No "${requestedStaffNo}" is already registered` });
      continue;
    }

    const unitDoc = resolveUnit(rawUnit);
    if (rawUnit && !unitDoc) {
      errors.push({ row: excelRowNum, message: `Unknown Department / Unit "${rawUnit}"` });
      continue;
    }
    if (staffType === 'LECTURER' && !unitDoc) {
      errors.push({ row: excelRowNum, message: 'Department / Faculty is required for lecturers' });
      continue;
    }

    let batchYear: number | null = null;
    if (rawBatch) {
      const parsedBatch = Number(rawBatch);
      if (!Number.isInteger(parsedBatch) || parsedBatch < 1980 || parsedBatch > 2100) {
        errors.push({ row: excelRowNum, message: `Invalid Batch Year "${rawBatch}"` });
        continue;
      }
      batchYear = parsedBatch;
    }

    const positions = Array.from(
      new Set([
        cfg.primaryPosition,
        ...parsePositions(rawPositions, false),
        ...parsePositions(rawHod, true),
      ]),
    );

    try {
      const staffNo = requestedStaffNo || nextStaffNo();
      const staffId = `staff-${staffNo}`;
      const passwordHash = await hashPassword(password);
      const userId = crypto.randomUUID();

      await usersCol.insertOne({
        _id: userId,
        email,
        passwordHash,
        roleName: 'STAFF',
        isActive: true,
        registrationStatus: 'APPROVED',
        createdAt: new Date(),
      } as UserRow);

      await staffCol.insertOne({
        _id: staffId,
        userId,
        staffNo,
        staffName,
        phoneNo,
        batchYear,
        address,
        unitId: unitDoc?._id ?? '',
        unitName: unitDoc?.unitName ?? '',
        joinedAt,
        leftDate: null,
        positions,
      });

      seenEmails.add(email);
      seenStaffNos.add(staffNo);
      created += 1;
    } catch (err) {
      errors.push({
        row: excelRowNum,
        message: err instanceof Error ? err.message : 'Failed to insert staff account',
      });
    }
  }

  return NextResponse.json({ created, errors });
}
