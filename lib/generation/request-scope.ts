// ============================================================================
// lib/generation/request-scope.ts
//
// Shared parsing for the `semesters: [{ semesterId, sectionIds }]` body shape
// used by the generate and validate endpoints. Kept in one place so the
// authoritative CMR validation and the enqueue path can never disagree about
// what scope was requested.
// ============================================================================

export interface SemesterScopeSelection {
  semesterId: string;
  sectionIds: string[];
}

export function parseScopeBody(
  body: { semesters?: SemesterScopeSelection[] } | null,
): Record<string, string[]> | null {
  if (!body || !Array.isArray(body.semesters)) return null;
  const scope: Record<string, string[]> = {};
  for (const entry of body.semesters) {
    if (!entry || typeof entry.semesterId !== 'string') continue;
    const sectionIds = Array.isArray(entry.sectionIds)
      ? [...new Set(entry.sectionIds.filter((id): id is string => typeof id === 'string'))]
      : [];
    // An empty section list means "all sections in this semester".
    scope[entry.semesterId] = sectionIds;
  }
  return Object.keys(scope).length > 0 ? scope : null;
}

export function scopeToMap(scope: Record<string, string[]> | null): Map<string, Set<string>> | null {
  if (!scope) return null;
  const out = new Map<string, Set<string>>();
  for (const [semesterId, sectionIds] of Object.entries(scope)) {
    out.set(semesterId, new Set(sectionIds));
  }
  return out.size > 0 ? out : null;
}
