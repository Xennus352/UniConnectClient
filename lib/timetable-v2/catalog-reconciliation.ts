export interface CatalogCourseRef {
  courseId: string;
  courseCode: string;
  courseName: string;
  semesterNo: number;
  unitCode?: string;
}

export interface CatalogCandidate {
  courseId: string;
  courseCode: string;
  courseName: string;
  semesterNo: number;
  matchReason: 'ELECTIVE_VARIANT' | 'SAME_NUMBER_SAME_SEMESTER';
}

export type CatalogReconciliationOutcome =
  | {
      status: 'EXACT_MATCH';
      course: CatalogCourseRef;
      mappedFromSourceCode: null;
    }
  | {
      status: 'EXPLICITLY_MAPPED';
      course: CatalogCourseRef;
      mappedFromSourceCode: string;
    }
  | {
      status: 'AMBIGUOUS_ELECTIVE';
      sourceCode: string;
      sourceRows: number[];
      candidates: CatalogCandidate[];
      code: 'AMBIGUOUS_COURSE_CODE';
      message: string;
    }
  | {
      status: 'UNRESOLVED';
      sourceCode: string;
      sourceRows: number[];
      candidates: CatalogCandidate[];
      code: 'UNRESOLVED_COURSE_CODE';
      message: string;
    };

/**
 * Reconcile a source Excel courseCode against the university course catalog.
 *
 * Rules (Phase 2.2 Section 5):
 * 1. Exact courseCode match first.
 * 2. Never silently replace CST-2101 with E-2101.
 * 3. Never automatically choose between CS-3157A (PHP) and CS-3157B (C#).
 * 4. Apply an explicit administrator-approved mapping ONLY when explicitly passed
 *    and confirmed against the catalog.
 */
export function reconcileCatalogCourse(params: {
  sourceCode: string;
  semesterNo: number;
  sourceRows: number[];
  catalog: readonly CatalogCourseRef[];
  /** Explicit admin-approved mapping: sourceCode (uppercase) -> target courseId */
  explicitMappings?: Readonly<Record<string, string>>;
}): CatalogReconciliationOutcome {
  const { sourceRows, semesterNo, catalog, explicitMappings } = params;
  const code = params.sourceCode.trim().toUpperCase();

  const exact = catalog.find((c) => c.courseCode.trim().toUpperCase() === code);
  if (exact) {
    return { status: 'EXACT_MATCH', course: exact, mappedFromSourceCode: null };
  }

  // Check explicit admin-approved mapping (only applied when explicitly confirmed)
  const mappedCourseId = explicitMappings?.[code];
  if (mappedCourseId) {
    const target = catalog.find(
      (c) => c.courseId === mappedCourseId || c.courseCode.trim().toUpperCase() === mappedCourseId.trim().toUpperCase(),
    );
    if (target) {
      return { status: 'EXPLICITLY_MAPPED', course: target, mappedFromSourceCode: code };
    }
  }

  // 1. Check elective / letter-suffixed variants (e.g. CS-3157 -> CS-3157A, CS-3157B)
  const electiveRegex = new RegExp(`^${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[A-Z]$`);
  const electiveCandidates: CatalogCandidate[] = catalog
    .filter((c) => electiveRegex.test(c.courseCode.trim().toUpperCase()))
    .map((c) => ({
      courseId: c.courseId,
      courseCode: c.courseCode,
      courseName: c.courseName,
      semesterNo: c.semesterNo,
      matchReason: 'ELECTIVE_VARIANT' as const,
    }));

  const rowsLabel = sourceRows.length > 0 ? `Row ${sourceRows.join(', ')}` : 'workbook';

  if (electiveCandidates.length > 0) {
    const listStr = electiveCandidates.map((c) => `${c.courseCode} — ${c.courseName}`).join(' | ');
    return {
      status: 'AMBIGUOUS_ELECTIVE',
      sourceCode: code,
      sourceRows,
      candidates: electiveCandidates,
      code: 'AMBIGUOUS_COURSE_CODE',
      message: `${rowsLabel}: Ambiguous course code "${code}" matches multiple separate catalog electives (${listStr}). Select the intended course explicitly before committing.`,
    };
  }

  // 2. Check near-code candidates with same 4-digit course number & same semester (e.g. CST-2101 -> E-2101)
  const numMatch = code.match(/(\d{4})$/);
  const nearCandidates: CatalogCandidate[] = [];
  if (numMatch) {
    const numSuffix = numMatch[1];
    for (const c of catalog) {
      const cNum = c.courseCode.trim().toUpperCase().match(/(\d{4})[A-Z]?$/);
      if (cNum && cNum[1] === numSuffix && c.semesterNo === semesterNo) {
        nearCandidates.push({
          courseId: c.courseId,
          courseCode: c.courseCode,
          courseName: c.courseName,
          semesterNo: c.semesterNo,
          matchReason: 'SAME_NUMBER_SAME_SEMESTER',
        });
      }
    }
  }

  if (nearCandidates.length > 0) {
    const listStr = nearCandidates.map((c) => `${c.courseCode} — ${c.courseName}`).join(' | ');
    return {
      status: 'UNRESOLVED',
      sourceCode: code,
      sourceRows,
      candidates: nearCandidates,
      code: 'UNRESOLVED_COURSE_CODE',
      message: `${rowsLabel}: Course "${code}" not found in catalog. Candidate match: ${listStr}. Explicit administrator mapping is required before committing.`,
    };
  }

  return {
    status: 'UNRESOLVED',
    sourceCode: code,
    sourceRows,
    candidates: [],
    code: 'UNRESOLVED_COURSE_CODE',
    message: `${rowsLabel}: Course "${code}" not found in university catalog.`,
  };
}
