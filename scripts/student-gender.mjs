// ============================================================================
// scripts/student-gender.mjs
//
// Synthetic gender assignment for the demo student cohort.
//
// The academic model did not carry a gender column, so the seed data is
// generated with one. The assignment is deterministic (re-running it never
// changes a value) and uses, in order:
//
//   1. the Burmese honorific in front of the name
//        Ko …  → MALE      Min … / Daw … / Ma … → FEMALE
//   2. an unambiguous Burmese given name
//   3. the numeric part of the roll number (even → MALE, odd → FEMALE)
//
// This is demo data only — the admin can correct any value on the
// "User Management → Students" page.
// ============================================================================

const MALE_PREFIXES = new Set(['ko']);
const FEMALE_PREFIXES = new Set(['min', 'daw', 'ma']);

/** Unambiguous Burmese given names (first token of the full name). */
const MALE_NAMES = new Set([
  'aung', 'bo', 'cho', 'hla', 'kaung', 'kyaw', 'naing', 'pyae', 'thant',
  'thein', 'thiha', 'thura', 'zaw',
]);
const FEMALE_NAMES = new Set([
  'ei', 'htun', 'htoo', 'khin', 'may', 'myint', 'mya', 'nay', 'nilar', 'nwe',
  'nyein', 'phyo', 'phyu', 'sai', 'san', 'sandar', 'sandi', 'sithu', 'su',
  'thet', 'thiri', 'wai', 'ye', 'zar',
]);

/**
 * The gender of a student, derived from name + roll number.
 * @param {string} studentName
 * @param {string} rollNo
 * @returns {'MALE'|'FEMALE'}
 */
export function syntheticGender(studentName, rollNo) {
  const tokens = String(studentName ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  // 1) honorific
  const first = tokens[0] ?? '';
  if (MALE_PREFIXES.has(first)) return 'MALE';
  if (FEMALE_PREFIXES.has(first)) return 'FEMALE';

  // 2) unambiguous given name
  if (MALE_NAMES.has(first)) return 'MALE';
  if (FEMALE_NAMES.has(first)) return 'FEMALE';

  // 3) deterministic fallback from the roll number
  const digits = String(rollNo ?? '').replace(/\D/g, '');
  const n = digits ? Number(digits) : 0;
  return n % 2 === 0 ? 'MALE' : 'FEMALE';
}
