import type {
  V2AssignmentMode,
  V2AssignmentSource,
  V2LecturerWorkloadCredit,
  V2MeetingType,
  V2RationalNumber,
} from './types';

// =========================================================================
// EXACT RATIONAL ARITHMETIC (ZERO INTEGER / FLOAT ROUNDING DRIFT)
// =========================================================================

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

export function reduceRational(numerator: number, denominator: number): V2RationalNumber {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    throw new Error(`Invalid rational number: ${numerator}/${denominator}`);
  }
  const sign = denominator < 0 ? -1 : 1;
  const num = Math.trunc(numerator) * sign;
  const den = Math.abs(Math.trunc(denominator));
  if (num === 0) return { numerator: 0, denominator: 1 };
  const g = gcd(num, den);
  return { numerator: num / g, denominator: den / g };
}

export function addRationals(a: V2RationalNumber, b: V2RationalNumber): V2RationalNumber {
  return reduceRational(
    a.numerator * b.denominator + b.numerator * a.denominator,
    a.denominator * b.denominator,
  );
}

export function sumRationals(list: readonly V2RationalNumber[]): V2RationalNumber {
  return list.reduce<V2RationalNumber>(
    (acc, r) => addRationals(acc, r),
    { numerator: 0, denominator: 1 },
  );
}

export function rationalToDecimal(r: V2RationalNumber, digits = 4): number {
  return Number((r.numerator / r.denominator).toFixed(digits));
}

export function formatRational(r: V2RationalNumber): string {
  const red = reduceRational(r.numerator, r.denominator);
  if (red.denominator === 1) return String(red.numerator);
  const dec = Number((red.numerator / red.denominator).toFixed(2));
  if (red.denominator === 2 || red.denominator === 4 || red.denominator === 5) {
    return String(red.numerator / red.denominator);
  }
  return `${red.numerator}/${red.denominator} (~${dec})`;
}

// =========================================================================
// CONFIRMED PHYSICS CATALOG IDENTITY (NOT A FRAGILE SUBSTRING CHECK)
// =========================================================================

export const CONFIRMED_PHYSICS_COURSE_CODES: ReadonlySet<string> = new Set(['P-1101', 'P-1201']);
export const CONFIRMED_PHYSICS_COURSE_IDS: ReadonlySet<string> = new Set([
  'course-P-1101',
  'course-P-1201',
]);

export function isConfirmedPhysicsCourse(
  courseId?: string | null,
  courseCode?: string | null,
  extraPhysicsCodes?: ReadonlySet<string>,
): boolean {
  if (courseId && CONFIRMED_PHYSICS_COURSE_IDS.has(courseId.trim())) return true;
  const code = String(courseCode ?? '').trim().toUpperCase();
  if (!code) return false;
  if (CONFIRMED_PHYSICS_COURSE_CODES.has(code)) return true;
  if (extraPhysicsCodes && extraPhysicsCodes.has(code)) return true;
  return false;
}

// =========================================================================
// SHARED LECTURER REF & RESOLUTION TYPES
// =========================================================================

export interface LecturerRef {
  staffId: string;
  staffName: string;
}

export interface AssignmentValidationIssue {
  code:
    | 'NO_LECTURERS'
    | 'NO_SECTIONS'
    | 'INVALID_PERIODS'
    | 'UNKNOWN_SECTION_MAPPING'
    | 'DUPLICATE_SECTION_MAPPING'
    | 'UNMAPPED_SECTIONS'
    | 'MALFORMED_SECTION_MAPPING'
    | 'MANUAL_REVIEW_REQUIRED'
    | 'DUPLICATE_LECTURER';
  message: string;
}

// =========================================================================
// RULE A — COMBINED CLASS CO-TEACHING (BALANCED WORKLOAD CREDIT)
// =========================================================================

export interface CombinedCoTeachingResult {
  ok: boolean;
  assignmentMode: 'COMBINED_CO_TEACHING';
  source: V2AssignmentSource;
  timetablePeriods: number;
  sections: string[];
  lecturers: LecturerRef[];
  workloadCredits: V2LecturerWorkloadCredit[];
  totalWorkloadPeriods: V2RationalNumber;
  issues: AssignmentValidationIssue[];
}

/**
 * Rule A — Combined Class Co-Teaching:
 * - Course timetable periods remain exact (`requiredPeriods`) — NEVER multiplied by lecturer count.
 * - Balanced workload credit = requiredPeriods / N using exact reduced rationals.
 * - SUM(workloadCredits) === requiredPeriods exactly (zero rounding error).
 */
export function resolveCombinedCoTeaching(params: {
  requiredPeriods: number;
  sections: readonly string[];
  lecturers: readonly LecturerRef[];
  source?: V2AssignmentSource;
}): CombinedCoTeachingResult {
  const issues: AssignmentValidationIssue[] = [];
  const uniqueLecturers: LecturerRef[] = [];
  const seen = new Set<string>();
  for (const l of params.lecturers) {
    const key = l.staffId || l.staffName.trim().toLowerCase();
    if (!key) continue;
    if (seen.has(key)) {
      issues.push({
        code: 'DUPLICATE_LECTURER',
        message: `Duplicate lecturer "${l.staffName}" in combined co-teaching assignment`,
      });
      continue;
    }
    seen.add(key);
    uniqueLecturers.push(l);
  }

  const sections = [...new Set(params.sections.map((s) => s.trim().toUpperCase()).filter(Boolean))];
  if (sections.length < 2) {
    issues.push({
      code: 'NO_SECTIONS',
      message: 'Combined class co-teaching requires at least 2 participating sections',
    });
  }
  if (!Number.isInteger(params.requiredPeriods) || params.requiredPeriods <= 0) {
    issues.push({
      code: 'INVALID_PERIODS',
      message: `Invalid combined required periods (${params.requiredPeriods})`,
    });
  }
  if (uniqueLecturers.length === 0) {
    issues.push({
      code: 'NO_LECTURERS',
      message: 'Combined class co-teaching requires at least 1 lecturer',
    });
  }

  const count = uniqueLecturers.length;
  const share = count > 0 ? reduceRational(1, count) : { numerator: 0, denominator: 1 };
  const perLecturerWorkload =
    count > 0 && params.requiredPeriods > 0
      ? reduceRational(params.requiredPeriods, count)
      : { numerator: 0, denominator: 1 };

  const workloadCredits: V2LecturerWorkloadCredit[] = uniqueLecturers.map((l) => ({
    staffId: l.staffId,
    staffName: l.staffName,
    sectionScope: sections,
    componentScope: ['LECTURE'],
    responsibilityShare: share,
    workloadPeriods: perLecturerWorkload,
    workloadDecimal: rationalToDecimal(perLecturerWorkload),
  }));

  const totalWorkloadPeriods = sumRationals(workloadCredits.map((c) => c.workloadPeriods));

  return {
    ok: issues.length === 0,
    assignmentMode: 'COMBINED_CO_TEACHING',
    source: params.source ?? 'UI_EXPLICIT',
    timetablePeriods: params.requiredPeriods,
    sections,
    lecturers: uniqueLecturers,
    workloadCredits,
    totalWorkloadPeriods,
    issues,
  };
}

// =========================================================================
// RULE B — SEPARATE SECTION OWNERSHIP (EXPLICIT & DETERMINISTIC AUTO)
// =========================================================================

export interface SectionOwnershipResult {
  ok: boolean;
  assignmentMode: 'SECTION_OWNERSHIP' | 'AUTO_DISTRIBUTED';
  source: V2AssignmentSource;
  /** sectionName -> assigned LecturerRef[] */
  sectionOwners: Record<string, LecturerRef[]>;
  unmappedSections: string[];
  workloadCredits: V2LecturerWorkloadCredit[];
  totalWorkloadPeriods: V2RationalNumber;
  issues: AssignmentValidationIssue[];
}

const SECTION_CANONICAL_ORDER = ['A', 'B', 'C', 'D', 'CT'];

export function sortSectionsCanonical(sections: readonly string[]): string[] {
  const unique = [...new Set(sections.map((s) => s.trim().toUpperCase()).filter(Boolean))];
  return unique.sort((a, b) => {
    const ia = SECTION_CANONICAL_ORDER.indexOf(a);
    const ib = SECTION_CANONICAL_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });
}

/**
 * Rule B — Separate Section Ownership:
 * - If explicitSectionMap is provided, it ALWAYS takes precedence over auto distribution.
 *   Unknown sections and unmapped sections are reported (never silently overwritten).
 * - If no explicit mapping exists (unprefixed lecturers):
 *   - 1 lecturer  -> owns ALL sections (e.g. A, B, C)
 *   - 2 lecturers -> L1 -> first section (A), L2 -> remaining sections (B, C)
 *   - 3 lecturers (for 3 sections) -> L1 -> A, L2 -> B, L3 -> C
 *   - > 3 lecturers or lecturers.length > sections.length -> MANUAL_REVIEW_REQUIRED (never guesses)
 */
export function resolveSeparateSectionOwnership(params: {
  sections: readonly string[];
  periodsPerSection: number;
  components?: readonly V2MeetingType[];
  unprefixedLecturers?: readonly LecturerRef[];
  explicitSectionMap?: Readonly<Record<string, readonly LecturerRef[]>>;
  source?: V2AssignmentSource;
}): SectionOwnershipResult {
  const sections = sortSectionsCanonical(params.sections);
  const components: V2MeetingType[] =
    params.components && params.components.length > 0 ? [...params.components] : ['LECTURE'];
  const issues: AssignmentValidationIssue[] = [];
  const sectionOwners: Record<string, LecturerRef[]> = {};

  if (sections.length === 0) {
    issues.push({ code: 'NO_SECTIONS', message: 'At least one section is required' });
  }
  if (!Number.isInteger(params.periodsPerSection) || params.periodsPerSection <= 0) {
    issues.push({
      code: 'INVALID_PERIODS',
      message: `Invalid periodsPerSection (${params.periodsPerSection})`,
    });
  }

  const hasExplicit =
    params.explicitSectionMap !== undefined && Object.keys(params.explicitSectionMap).length > 0;
  let mode: 'SECTION_OWNERSHIP' | 'AUTO_DISTRIBUTED' = hasExplicit
    ? 'SECTION_OWNERSHIP'
    : 'AUTO_DISTRIBUTED';
  let source: V2AssignmentSource =
    params.source ?? (hasExplicit ? 'UI_EXPLICIT' : 'UI_AUTO');

  if (hasExplicit && params.explicitSectionMap) {
    const validSet = new Set(sections);
    for (const [rawSec, list] of Object.entries(params.explicitSectionMap)) {
      const sec = rawSec.trim().toUpperCase();
      if (!validSet.has(sec)) {
        issues.push({
          code: 'UNKNOWN_SECTION_MAPPING',
          message: `Section "${sec}" is not in course sections (${sections.join(', ')})`,
        });
        continue;
      }
      const dedup: LecturerRef[] = [];
      const seen = new Set<string>();
      for (const l of list) {
        const k = l.staffId || l.staffName.trim().toLowerCase();
        if (!k || seen.has(k)) continue;
        seen.add(k);
        dedup.push(l);
      }
      if (dedup.length > 0) sectionOwners[sec] = dedup;
    }
  } else {
    const lecturers = params.unprefixedLecturers ?? [];
    if (lecturers.length === 0) {
      issues.push({ code: 'NO_LECTURERS', message: 'At least one lecturer is required' });
    } else if (lecturers.length > 3 || lecturers.length > sections.length) {
      issues.push({
        code: 'MANUAL_REVIEW_REQUIRED',
        message: `Cannot deterministically auto-distribute ${lecturers.length} lecturer(s) across ${sections.length} section(s) (${sections.join(', ')}). Provide explicit section mappings.`,
      });
    } else if (lecturers.length === 1) {
      for (const sec of sections) sectionOwners[sec] = [lecturers[0]];
    } else if (lecturers.length === 2) {
      sectionOwners[sections[0]] = [lecturers[0]];
      for (let i = 1; i < sections.length; i++) {
        sectionOwners[sections[i]] = [lecturers[1]];
      }
    } else if (lecturers.length === 3 && sections.length === 3) {
      sectionOwners[sections[0]] = [lecturers[0]];
      sectionOwners[sections[1]] = [lecturers[1]];
      sectionOwners[sections[2]] = [lecturers[2]];
    } else {
      issues.push({
        code: 'MANUAL_REVIEW_REQUIRED',
        message: `Cannot deterministically auto-distribute ${lecturers.length} lecturers across ${sections.length} sections. Provide explicit section mappings.`,
      });
    }
    mode = 'AUTO_DISTRIBUTED';
    source = params.source ?? 'UI_AUTO';
  }

  const unmappedSections = sections.filter((s) => !sectionOwners[s] || sectionOwners[s].length === 0);
  if (unmappedSections.length > 0 && issues.every((i) => i.code !== 'MANUAL_REVIEW_REQUIRED' && i.code !== 'NO_LECTURERS')) {
    issues.push({
      code: 'UNMAPPED_SECTIONS',
      message: `Unmapped section(s): ${unmappedSections.join(', ')}`,
    });
  }

  // Aggregate exact workload credits per lecturer across owned sections
  const creditByStaff = new Map<
    string,
    { ref: LecturerRef; sections: string[]; workload: V2RationalNumber }
  >();
  for (const sec of sections) {
    const owners = sectionOwners[sec] ?? [];
    if (owners.length === 0) continue;
    const perOwner =
      params.periodsPerSection > 0
        ? reduceRational(params.periodsPerSection, owners.length)
        : { numerator: 0, denominator: 1 };
    for (const l of owners) {
      const k = l.staffId || l.staffName.trim().toLowerCase();
      const cur = creditByStaff.get(k) ?? {
        ref: l,
        sections: [],
        workload: { numerator: 0, denominator: 1 },
      };
      cur.sections.push(sec);
      cur.workload = addRationals(cur.workload, perOwner);
      creditByStaff.set(k, cur);
    }
  }

  const totalCourseSectionPeriods = sections.length * Math.max(0, params.periodsPerSection);
  const workloadCredits: V2LecturerWorkloadCredit[] = [...creditByStaff.values()].map((entry) => {
    const share =
      totalCourseSectionPeriods > 0
        ? reduceRational(
            entry.workload.numerator,
            entry.workload.denominator * totalCourseSectionPeriods,
          )
        : { numerator: 0, denominator: 1 };
    return {
      staffId: entry.ref.staffId,
      staffName: entry.ref.staffName,
      sectionScope: entry.sections,
      componentScope: components,
      responsibilityShare: share,
      workloadPeriods: entry.workload,
      workloadDecimal: rationalToDecimal(entry.workload),
    };
  });

  const totalWorkloadPeriods = sumRationals(workloadCredits.map((c) => c.workloadPeriods));

  return {
    ok: issues.length === 0,
    assignmentMode: mode,
    source,
    sectionOwners,
    unmappedSections,
    workloadCredits,
    totalWorkloadPeriods,
    issues,
  };
}

// =========================================================================
// RULE C — PHYSICS LECTURE / PRACTICAL COMPONENT OWNERSHIP
// =========================================================================

export interface PhysicsComponentResult {
  ok: boolean;
  assignmentMode: 'COMPONENT_OWNERSHIP';
  source: V2AssignmentSource;
  lectureOwner: LecturerRef | null;
  practicalOwner: LecturerRef | null;
  lecturePeriods: number;
  practicalPeriods: number;
  totalTimetablePeriods: number;
  workloadCredits: V2LecturerWorkloadCredit[];
  totalWorkloadPeriods: V2RationalNumber;
  issues: AssignmentValidationIssue[];
}

/**
 * Rule C — Physics Lecture / Practical Responsibility:
 * - Confirmed Physics courses only (P-1101 / P-1201).
 * - Explicit component assignments (LECTURE / PRACTICAL) always take precedence.
 * - 1 lecturer -> owns BOTH LECTURE and PRACTICAL (total = lecturePeriods + practicalPeriods).
 * - 2 lecturers -> L1 owns LECTURE, L2 owns PRACTICAL (L1 = lecturePeriods, L2 = practicalPeriods).
 * - > 2 lecturers without explicit mapping -> MANUAL_REVIEW_REQUIRED (never guesses).
 */
export function resolvePhysicsComponentOwnership(params: {
  courseId?: string | null;
  courseCode?: string | null;
  lecturePeriods: number;
  practicalPeriods: number;
  sections: readonly string[];
  lecturers?: readonly LecturerRef[];
  explicitLectureOwner?: LecturerRef | null;
  explicitPracticalOwner?: LecturerRef | null;
  source?: V2AssignmentSource;
}): PhysicsComponentResult {
  const issues: AssignmentValidationIssue[] = [];
  const sections = sortSectionsCanonical(params.sections);

  if (!isConfirmedPhysicsCourse(params.courseId, params.courseCode)) {
    issues.push({
      code: 'MANUAL_REVIEW_REQUIRED',
      message: `Course "${params.courseCode ?? params.courseId}" is not a confirmed Physics course (P-1101 / P-1201)`,
    });
  }
  if (params.lecturePeriods <= 0 || params.practicalPeriods <= 0) {
    issues.push({
      code: 'INVALID_PERIODS',
      message: `Physics component ownership requires positive Lecture (${params.lecturePeriods}) and Practical (${params.practicalPeriods}) periods`,
    });
  }

  let lectureOwner: LecturerRef | null = params.explicitLectureOwner ?? null;
  let practicalOwner: LecturerRef | null = params.explicitPracticalOwner ?? null;
  const hasExplicit = Boolean(lectureOwner || practicalOwner);

  if (!hasExplicit) {
    const list = params.lecturers ?? [];
    if (list.length === 0) {
      issues.push({
        code: 'NO_LECTURERS',
        message: 'Physics requires at least one lecturer',
      });
    } else if (list.length === 1) {
      lectureOwner = list[0];
      practicalOwner = list[0];
    } else if (list.length === 2) {
      lectureOwner = list[0];
      practicalOwner = list[1];
    } else {
      issues.push({
        code: 'MANUAL_REVIEW_REQUIRED',
        message: `Physics has ${list.length} lecturers without explicit LECTURE/PRACTICAL mapping. Manual review required.`,
      });
    }
  } else {
    if (!lectureOwner) {
      issues.push({
        code: 'MANUAL_REVIEW_REQUIRED',
        message: 'Explicit Physics mapping is missing a LECTURE lecturer',
      });
    }
    if (!practicalOwner) {
      issues.push({
        code: 'MANUAL_REVIEW_REQUIRED',
        message: 'Explicit Physics mapping is missing a PRACTICAL lecturer',
      });
    }
  }

  const totalPeriods = Math.max(0, params.lecturePeriods) + Math.max(0, params.practicalPeriods);
  const workloadCredits: V2LecturerWorkloadCredit[] = [];

  if (lectureOwner && practicalOwner) {
    const samePerson =
      (lectureOwner.staffId && lectureOwner.staffId === practicalOwner.staffId) ||
      lectureOwner.staffName.trim().toLowerCase() === practicalOwner.staffName.trim().toLowerCase();

    if (samePerson) {
      const wp = reduceRational(totalPeriods, 1);
      workloadCredits.push({
        staffId: lectureOwner.staffId,
        staffName: lectureOwner.staffName,
        sectionScope: sections,
        componentScope: ['LECTURE', 'PRACTICAL'],
        responsibilityShare: { numerator: 1, denominator: 1 },
        workloadPeriods: wp,
        workloadDecimal: rationalToDecimal(wp),
      });
    } else {
      const lecWp = reduceRational(params.lecturePeriods, 1);
      const pracWp = reduceRational(params.practicalPeriods, 1);
      workloadCredits.push(
        {
          staffId: lectureOwner.staffId,
          staffName: lectureOwner.staffName,
          sectionScope: sections,
          componentScope: ['LECTURE'],
          responsibilityShare: totalPeriods > 0 ? reduceRational(params.lecturePeriods, totalPeriods) : { numerator: 0, denominator: 1 },
          workloadPeriods: lecWp,
          workloadDecimal: rationalToDecimal(lecWp),
        },
        {
          staffId: practicalOwner.staffId,
          staffName: practicalOwner.staffName,
          sectionScope: sections,
          componentScope: ['PRACTICAL'],
          responsibilityShare: totalPeriods > 0 ? reduceRational(params.practicalPeriods, totalPeriods) : { numerator: 0, denominator: 1 },
          workloadPeriods: pracWp,
          workloadDecimal: rationalToDecimal(pracWp),
        },
      );
    }
  }

  return {
    ok: issues.length === 0,
    assignmentMode: 'COMPONENT_OWNERSHIP',
    source: params.source ?? (hasExplicit ? 'UI_EXPLICIT' : 'UI_AUTO'),
    lectureOwner,
    practicalOwner,
    lecturePeriods: params.lecturePeriods,
    practicalPeriods: params.practicalPeriods,
    totalTimetablePeriods: totalPeriods,
    workloadCredits,
    totalWorkloadPeriods: sumRationals(workloadCredits.map((c) => c.workloadPeriods)),
    issues,
  };
}

// =========================================================================
// RULE D — STRICT EXPLICIT EXCEL SECTION MAPPING PARSER
// =========================================================================

export interface ParsedExplicitLecturerCell {
  isExplicitSectionMapped: boolean;
  /** sectionName -> lecturer names (only populated when isExplicitSectionMapped === true) */
  explicitBySection: Record<string, string[]>;
  /** Unprefixed lecturer names (only populated when isExplicitSectionMapped === false) */
  unprefixedLecturers: string[];
  unmappedSections: string[];
  issues: AssignmentValidationIssue[];
}

/**
 * Strict section-prefix grammar:
 * Matches "A: Daw Mya", "Section A: Daw Mya", "ct : U Zaw" — ONLY short valid section tokens
 * (1–4 ASCII letters/digits, optionally preceded by "Section ").
 * Prevents misinterpreting arbitrary colons inside text as section prefixes.
 */
const STRICT_SECTION_PREFIX_RE = /^(?:section\s+)?([A-Za-z]{1,4})\s*:\s*(.*)$/i;

export function parseExplicitLecturerCell(
  raw: string,
  courseSections: readonly string[],
  options?: { allowDuplicateSectionCoTeaching?: boolean },
): ParsedExplicitLecturerCell {
  const cleaned = raw.replace(/\u00a0/g, ' ').trim();
  const validSections = sortSectionsCanonical(courseSections);
  const validSet = new Set(validSections);

  if (!cleaned) {
    return {
      isExplicitSectionMapped: false,
      explicitBySection: {},
      unprefixedLecturers: [],
      unmappedSections: validSections,
      issues: [{ code: 'NO_LECTURERS', message: 'Lecturer cell is empty' }],
    };
  }

  // Split by semicolon or newline to detect explicit section-prefixed entries
  const segments = cleaned
    .split(/[;\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const prefixMatches = segments.map((seg) => ({
    seg,
    match: seg.match(STRICT_SECTION_PREFIX_RE),
  }));

  const anyPrefix = prefixMatches.some((p) => p.match !== null);

  if (!anyPrefix) {
    // Unprefixed lecturer list (separated by "+")
    const names = cleaned
      .split(/\s*\+\s*/)
      .map((n) => n.trim().replace(/\s+/g, ' '))
      .filter(Boolean);
    const dedup = [...new Set(names)];
    return {
      isExplicitSectionMapped: false,
      explicitBySection: {},
      unprefixedLecturers: dedup,
      unmappedSections: [],
      issues: dedup.length === 0 ? [{ code: 'NO_LECTURERS', message: 'No lecturer name found' }] : [],
    };
  }

  // Explicit section-mapped cell! Validate EVERY segment strictly — never silently discard!
  const explicitBySection: Record<string, string[]> = {};
  const issues: AssignmentValidationIssue[] = [];
  const seenSectionCount = new Map<string, number>();

  for (const { seg, match } of prefixMatches) {
    if (!match) {
      issues.push({
        code: 'MALFORMED_SECTION_MAPPING',
        message: `Malformed section-to-lecturer mapping entry: "${seg}" (expected "Section: Lecturer Name")`,
      });
      continue;
    }

    const sec = match[1].trim().toUpperCase();
    const rawNames = match[2].trim();

    if (validSet.size > 0 && !validSet.has(sec)) {
      issues.push({
        code: 'UNKNOWN_SECTION_MAPPING',
        message: `Unknown section "${sec}" in mapping "${seg}" (course sections: ${validSections.join(', ')})`,
      });
      continue;
    }

    const names = rawNames
      .split(/\s*\+\s*/)
      .map((n) => n.trim().replace(/\s+/g, ' '))
      .filter(Boolean);

    if (names.length === 0) {
      issues.push({
        code: 'MALFORMED_SECTION_MAPPING',
        message: `Missing lecturer name for section "${sec}" in "${seg}"`,
      });
      continue;
    }

    const prevCount = seenSectionCount.get(sec) ?? 0;
    seenSectionCount.set(sec, prevCount + 1);
    if (prevCount >= 1 && !options?.allowDuplicateSectionCoTeaching) {
      issues.push({
        code: 'DUPLICATE_SECTION_MAPPING',
        message: `Duplicate mapping for section "${sec}" in "${seg}"`,
      });
      continue;
    }

    const list = explicitBySection[sec] ?? [];
    for (const n of names) {
      if (!list.includes(n)) list.push(n);
    }
    explicitBySection[sec] = list;
  }

  const unmappedSections = validSections.filter(
    (s) => !explicitBySection[s] || explicitBySection[s].length === 0,
  );
  if (unmappedSections.length > 0) {
    issues.push({
      code: 'UNMAPPED_SECTIONS',
      message: `Explicit mapping is missing section(s): ${unmappedSections.join(', ')}`,
    });
  }

  return {
    isExplicitSectionMapped: true,
    explicitBySection,
    unprefixedLecturers: [],
    unmappedSections,
    issues,
  };
}

export function getAssignmentModeLabel(mode?: V2AssignmentMode): string {
  switch (mode) {
    case 'COMBINED_CO_TEACHING':
      return 'Combined Co-Teaching';
    case 'SECTION_OWNERSHIP':
      return 'Explicit Section Ownership';
    case 'COMPONENT_OWNERSHIP':
      return 'Physics Component Ownership';
    case 'AUTO_DISTRIBUTED':
      return 'Auto-Distributed Section Ownership';
    default:
      return 'Legacy Assignment';
  }
}
