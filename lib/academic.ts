import 'server-only';

// Shared helpers for the academic domain: user/staff/student lookups against
// Mongo and DTO mappers matching the client interfaces in
// `components/shared/api.ts`. Route handlers import these instead of re-using
// the Spring JPA entity graph.

import { collection, COL } from './mongo';
import type { SessionIdentity } from './session';

/** Client roles that count as staff (mirrors server.mjs STAFF_ROLES). */
export const STAFF_CLIENT_ROLES = new Set(['admin', 'lecturer', 'student-affair']);

export function isStaffRole(role: string | undefined | null): boolean {
  return !!role && STAFF_CLIENT_ROLES.has(role);
}

export function isAdminRole(role: string | undefined | null): boolean {
  return role === 'admin';
}

export interface UserRow {
  _id: string;
  email: string;
  roleName: 'SYSTEM_ADMIN' | 'STAFF' | 'STUDENT';
  isActive: boolean;
  registrationStatus?: string | null;
  lastLogin?: string | Date | null;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
  passwordHash?: string;
}

export interface StaffRow {
  _id: string;
  userId: string;
  staffNo: string;
  staffName: string;
  phoneNo?: string | null;
  batchYear?: number | null;
  address?: string | null;
  unitId?: string;
  unitName?: string;
  joinedAt?: string | null;
  leftDate?: string | null;
  positions?: string[];
}

export interface StudentRow {
  _id: string;
  userId: string;
  rollNo: string;
  studentName: string;
  phoneNo?: string | null;
  address?: string | null;
  batchYear?: number | null;
  majorId?: string;
  majorCode?: string;
  semesterId?: string;
  semesterNo?: number;
  sectionId?: string;
  sectionName?: string;
  termId?: string;
  /** Gender recorded on the profile; null when not specified. */
  gender?: 'MALE' | 'FEMALE' | null;
}

export async function getUserByEmail(email: string): Promise<UserRow | null> {
  if (!email) return null;
  return collection<UserRow>(COL.users).findOne({ email: email.trim().toLowerCase() });
}

export async function getUserById(userId: string): Promise<UserRow | null> {
  if (!userId) return null;
  return collection<UserRow>(COL.users).findOne({ _id: userId });
}

export async function getStaffById(staffId: string): Promise<StaffRow | null> {
  if (!staffId) return null;
  return collection<StaffRow>(COL.staff).findOne({ _id: staffId });
}

export async function getStudentById(studentId: string): Promise<StudentRow | null> {
  if (!studentId) return null;
  return collection<StudentRow>(COL.students).findOne({ _id: studentId });
}

/** Staff profile of the signed-in user (via users.email → staff.userId). */
export async function getStaffByEmail(email: string): Promise<StaffRow | null> {
  const user = await getUserByEmail(email);
  if (!user) return null;
  return collection<StaffRow>(COL.staff).findOne({ userId: user._id });
}

/** Student profile of the signed-in user (via users.email → students.userId). */
export async function getStudentByEmail(email: string): Promise<StudentRow | null> {
  const user = await getUserByEmail(email);
  if (!user) return null;
  return collection<StudentRow>(COL.students).findOne({ userId: user._id });
}

export async function getStaffByUserId(userId: string): Promise<StaffRow | null> {
  if (!userId) return null;
  return collection<StaffRow>(COL.staff).findOne({ userId });
}

export async function getStudentByUserId(userId: string): Promise<StudentRow | null> {
  if (!userId) return null;
  return collection<StudentRow>(COL.students).findOne({ userId });
}

/** Academic year currently attached to a student's term (null when unknown). */
export async function getAcademicYearOfTerm(termId: string | undefined): Promise<number | null> {
  if (!termId) return null;
  const term = await collection<{ _id: string; academicYear?: number }>(COL.academicTerms).findOne({ _id: termId });
  return term?.academicYear ?? null;
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

/** StaffRecord DTO — see components/shared/api.ts. */
export function staffToDto(staff: StaffRow) {
  return {
    staffId: staff._id,
    userId: staff.userId,
    staffNo: staff.staffNo,
    staffName: staff.staffName,
    phoneNo: staff.phoneNo ?? null,
    batchYear: staff.batchYear ?? null,
    address: staff.address ?? null,
    unitId: staff.unitId ?? '',
    unitName: staff.unitName ?? '',
    joinedAt: staff.joinedAt ?? null,
    leftDate: staff.leftDate ?? null,
    positions: staff.positions ?? [],
  };
}

/** StudentRecord DTO — see components/shared/api.ts. */
export function studentToDto(student: StudentRow, email: string, academicYear: number | null) {
  return {
    studentId: student._id,
    userId: student.userId,
    email,
    majorId: student.majorId ?? '',
    majorCode: student.majorCode ?? '',
    semesterId: student.semesterId ?? '',
    semesterNo: student.semesterNo ?? 0,
    sectionId: student.sectionId ?? '',
    sectionName: student.sectionName ?? '',
    termId: student.termId ?? '',
    academicYear: academicYear ?? 0,
    rollNo: student.rollNo,
    studentName: student.studentName,
    phoneNo: student.phoneNo ?? null,
    address: student.address ?? null,
    batchYear: student.batchYear ?? null,
    gender: student.gender ?? null,
  };
}

/** UserRecord DTO — see components/shared/api.ts. */
export function userToDto(user: UserRow) {
  return {
    userId: user._id,
    email: user.email,
    roleName: user.roleName,
    isActive: user.isActive !== false,
    registrationStatus: user.registrationStatus ?? 'APPROVED',
    lastLogin: iso(user.lastLogin),
    createdAt: iso(user.createdAt),
  };
}

/** The identity of the signed-in staff member, or null for students. */
export async function currentStaff(identity: SessionIdentity): Promise<StaffRow | null> {
  return getStaffByEmail(identity.email);
}

/** The identity of the signed-in student, or null for staff. */
export async function currentStudent(identity: SessionIdentity): Promise<StudentRow | null> {
  return getStudentByEmail(identity.email);
}
