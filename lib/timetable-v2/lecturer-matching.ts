export interface StaffDirectoryEntry {
  _id: string;
  staffName: string;
  staffNo: string;
}

export type LecturerMatchResult =
  | {
      status: 'MATCHED';
      staff: { _id: string; staffName: string };
      normalizedKey: string;
    }
  | {
      status: 'AMBIGUOUS';
      normalizedKey: string;
      candidates: Array<{ _id: string; staffName: string; staffNo: string }>;
      message: string;
    }
  | {
      status: 'UNMATCHED';
      normalizedKey: string;
    };

const TRAILING_UNIT_CODE_RE = /\s+(fcs|fcst|fis|fc|dnl|dns|itsm)$/i;

/**
 * Conservative lecturer name normalization (Phase 2.2 Section 6):
 * - Trims leading/trailing whitespace.
 * - Normalizes punctuation spacing safely (e.g. "Dr.Nway" -> "dr. nway", "Dr.  Nway" -> "dr. nway").
 * - Collapses repeated internal whitespace.
 * - Preserves all meaningful name characters and titles.
 * - Never performs broad substring/fuzzy merging.
 */
export function normalizeLecturerName(raw: string): string {
  return raw
    .replace(/\u00a0/g, ' ')
    .trim()
    .replace(/\.\s*/g, '. ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export interface PreparedStaffIndex {
  byNormalizedName: Map<string, StaffDirectoryEntry[]>;
  byStaffNo: Map<string, StaffDirectoryEntry[]>;
}

/** Build O(N) indexed staff lookup maps once per import (avoids O(rows * staff) rescans). */
export function buildStaffDirectoryIndex(staff: readonly StaffDirectoryEntry[]): PreparedStaffIndex {
  const byNormalizedName = new Map<string, StaffDirectoryEntry[]>();
  const byStaffNo = new Map<string, StaffDirectoryEntry[]>();

  for (const s of staff) {
    const norm = normalizeLecturerName(s.staffName);
    if (norm) {
      const list = byNormalizedName.get(norm) ?? [];
      list.push(s);
      byNormalizedName.set(norm, list);
    }
    const no = s.staffNo.trim().toLowerCase();
    if (no) {
      const list = byStaffNo.get(no) ?? [];
      list.push(s);
      byStaffNo.set(no, list);
    }
  }

  return { byNormalizedName, byStaffNo };
}

/**
 * Conservatively match a raw lecturer name against the indexed staff directory.
 * - Exact normalized name or staffNo match first.
 * - If multiple staff records normalize to the same identity, returns AMBIGUOUS (never auto-selects).
 * - Optional fallback strips ONLY an explicit trailing academic unit code (e.g. "Daw Thiri Win FCS")
 *   and re-runs exact normalized lookup (again rejecting ambiguity).
 * - Never performs broad substring matching that could collapse distinct staff identities.
 */
export function matchLecturerConservatively(
  rawName: string,
  index: PreparedStaffIndex,
): LecturerMatchResult {
  const key = normalizeLecturerName(rawName);
  if (!key) return { status: 'UNMATCHED', normalizedKey: '' };

  const resolveCandidates = (hits: StaffDirectoryEntry[] | undefined, lookupKey: string): LecturerMatchResult | null => {
    if (!hits || hits.length === 0) return null;
    if (hits.length === 1) {
      return {
        status: 'MATCHED',
        staff: { _id: hits[0]._id, staffName: hits[0].staffName },
        normalizedKey: lookupKey,
      };
    }
    return {
      status: 'AMBIGUOUS',
      normalizedKey: lookupKey,
      candidates: hits.map((h) => ({ _id: h._id, staffName: h.staffName, staffNo: h.staffNo })),
      message: `Lecturer "${rawName.trim()}" matches ${hits.length} staff records (${hits.map((h) => `${h.staffName} [${h.staffNo}]`).join(', ')}). Explicit disambiguation required.`,
    };
  };

  // 1. Exact normalized name match
  const byName = resolveCandidates(index.byNormalizedName.get(key), key);
  if (byName) return byName;

  // 2. Exact staffNo match
  const byNo = resolveCandidates(index.byStaffNo.get(key), key);
  if (byNo) return byNo;

  // 3. Exact match after stripping ONLY a known trailing unit code (e.g. "Daw Thiri Win FCS")
  const stripped = key.replace(TRAILING_UNIT_CODE_RE, '').trim();
  if (stripped && stripped !== key) {
    const byStripped = resolveCandidates(index.byNormalizedName.get(stripped), stripped);
    if (byStripped) return byStripped;
  }

  return { status: 'UNMATCHED', normalizedKey: key };
}
