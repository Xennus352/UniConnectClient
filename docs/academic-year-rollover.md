# Academic-year rollover

Teaching assignments and combined classes are **term-scoped**. A term belongs
to exactly one academic year, and a new academic year starts on **1 November**
and ends on **31 October**:

| Academic year | Starts | Ends |
|---|---|---|
| AY 2026 | 2026-11-01 | 2027-10-31 |
| AY 2027 | 2027-11-01 | 2028-10-31 |
| AY 2028 | 2028-11-01 | 2029-10-31 |

The active academic year is derived from the current date
(`getAcademicYearFromDate` in `lib/academic-year.ts`), so 31 Oct 2027 still
belongs to AY 2026 and 1 Nov 2027 starts AY 2027.

**Storage vs display.** The database stores the academic year as its start
year (`academicYear: 2026`) so sorting, filtering and term ids stay simple.
Everything shown to people renders the full range instead:
`formatAcademicYear(2026)` → `2026-2027`. The helper is idempotent (an
already-ranged value comes back unchanged) and is the single place that decides
the format, so midterm and final terms of the same year both read
`Midterm 2026-2027` / `Final 2026-2027`. API responses for generations,
assignments, groups and timetable lobbies return the range string too.

Without a rollover, every teaching assignment would stay on the original
`term-active` (AY 2026) forever: the generation input loader only falls back to
a base term with the **same** `academicYear`, so an AY 2027 generation would
find zero assignments. The rollover fixes that.

## What a rollover does

Run after 1 November (or with an explicit date for a backfill/test):

1. **Resolve the regular base term for the date-derived academic year**
   - If `term-base-<year>-<year+1>` exists, use it.
   - Otherwise adopt the existing regular (non-exam) term for that year. The
     clone's legacy `term-active` is preferred, so AY 2026 keeps its 215
     assignments instead of creating a duplicate term.
   - Otherwise create `term-base-<year>-<year+1>` with the date-derived range.
     It is created as `UPCOMING` and only promoted to `ACTIVE` after the copy
     succeeds, so a failed rollover never becomes the app's default term.
   - Legacy base terms have their `startDate`/`endDate` corrected to
     `YYYY-11-01` … `YYYY+1-10-31`.
2. **Ensure midterm/final exam terms exist** for the current and next academic
   year (`term-midterm-…`, `term-final-…`). Existing rows are left untouched.
3. **Copy the previous year's teaching data**
   - Source: the newest earlier regular term that owns at least one
     non-cancelled teaching assignment.
   - Copies only non-cancelled assignments. Rows keep their course, staff,
     section and `assignmentStatus`; `assignedAt` becomes the rollover time and
     `assignedByStaffId` is preserved.
   - Each copy records `rolledFromTermId` and `rolledFromAssignmentId`.
   - Copies combined-class groups and remaps every member id to the new
     assignment id. String-style and object-style members are both supported.
     Members whose assignment was cancelled/not copied are dropped; a group left
     with no members is skipped.
   - Groups record `rolledFromTermId` and `rolledFromGroupId`.
   - History is never moved or deleted: the old term keeps its own assignments,
     groups, schedules and attendance.
4. **Apply year-level statuses**
   - current academic year → `ACTIVE`
   - next academic year → `UPCOMING`
   - every other year → `INACTIVE`

## Idempotency and manual data

The operation is safe to rerun:

- Copies are matched by `rolledFromAssignmentId` / `rolledFromGroupId`, so a
  rerun inserts only missing rows and never duplicates.
- If the target base term already contains **manually managed** assignments or
  groups (rows without a rollover marker), that term is treated as
  authoritative and the automatic copy is skipped. The report explains why.
- `dryRun`/`--dry-run` writes nothing.

## Running it

```bash
# Preview the plan for today
npm run academic-year:rollover -- --dry-run

# Apply for today (use after 1 November)
npm run academic-year:rollover

# Backfill or test a specific date (local noon)
npm run academic-year:rollover -- --date=2027-11-02
```

The CLI validates the database configuration with the same fail-closed guard as
the web server (`lib/db-config.mjs`), so `MONGODB_DB` must be set and explicitly
allowed outside production.

Admin-only HTTP trigger:

```http
POST /api/academic-years/rollover
Content-Type: application/json

{ "dryRun": true }
```

Optional body field `date: "YYYY-MM-DD"` overrides the effective date. The
response is the full rollover report (target year/term, source term, copy
counts, status changes, notes).

## Report fields

| Field | Meaning |
|---|---|
| `targetAcademicYear` | Date-derived academic year (start year). |
| `targetTermId` | Regular base term that owns the year's teaching data. |
| `baseTermCreated` / `baseTermAdopted` | Whether a new canonical term was created or an existing regular term was reused. |
| `baseTermDatesUpdated` | Legacy term dates were corrected to 1 Nov – 31 Oct. |
| `sourceTermId` | Previous base term copied from, or `null`. |
| `assignmentsCopied` / `assignmentsAlreadyPresent` | New copies vs. copies found from an earlier run. |
| `groupsCopied` / `groupsSkippedEmpty` | Combined classes copied vs. skipped because every member was dropped. |
| `statusChanges` | Term status transitions applied (`from` → `to`). |
| `notes` | Manual-target skips and other explanations. |

## Verification

```bash
node --experimental-transform-types --env-file=.env.local lib/academic-year.test.ts
```

The suite uses an isolated throwaway database and covers the date boundary,
dry run, adoption of `term-active`, AY 2027 creation/copy/remap, idempotent
rerun and manual-target protection.

Useful live queries after a rollover:

```js
// Terms and statuses
db.academicTerms.find({}, { academicYear: 1, startDate: 1, endDate: 1, status: 1, examTypeId: 1 })
  .sort({ academicYear: 1, examTypeId: 1 });

// Assignments per term
db.teachingAssignments.aggregate([
  { $group: { _id: '$termId', total: { $sum: 1 },
      cancelled: { $sum: { $cond: [{ $eq: ['$assignmentStatus', 'CANCELLED'] }, 1, 0] } } } },
]);

// Rollover copies only
db.teachingAssignments.find({ rolledFromTermId: { $exists: true } });
db.teachingAssignmentGroups.find({ rolledFromTermId: { $exists: true } });
```
