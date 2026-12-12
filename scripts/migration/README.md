# Neon → MongoDB migration toolkit (fail-closed; no live migration executed)

> **Status: no migration has been run. No live database write is authorized.**
> **LIVE MIGRATION = NO-GO.**
> This directory is a fail-closed framework plus the audit-derived crosswalks.
> A write executor **exists** and is fully gated, but the production write gate
> remains **CLOSED**: the first batch is blocked by operator decisions, the
> missing clone and the unapproved rehearsal HOLD points. Decision register:
> **5 APPROVED, 9 OPEN**; D9's approval is stale (see the plan, §5.4).

## Why nothing was executed

An environment check (2026-10-19) found:

| Item | Result |
| --- | --- |
| MongoDB reachable | yes, `uniconnect` on `localhost:27017` (docker `uniconnect-mongo`) |
| Is that a clone? | **No.** It is the single app/dev database (271 users, 241 students, …). |
| Second/clone MongoDB | **none** (no clone database, no second volume/container) |
| PostgreSQL/Neon configured for the **client app** | **none** (`NEON_DATABASE_URL` unset; no pg config in `.env.local`) |
| Neon configured for the **migration only** | yes, via `.env.migration.local`; the role has 31 table grants and **0 write grants** |
| Clone marker document | **absent** from the live target (`_migration_meta` = 0 documents) |

Writing to the only MongoDB would destroy user data, so the write gate is
**CLOSED** by default and the writable factory refuses the live database even if
every environment variable is set. The gate, not the absence of a command, is
the safety argument.

## Safety model

`openTargetWritable()` is the **only** write-capable factory. It refuses a live
database **before it connects**, and then requires **all** of the following
before it returns a handle:

1. `MIGRATION_ALLOW_WRITES=1`
2. a **positive allowlist** matches the computed target identity:
   `MIGRATION_ALLOWED_TARGET_IDS` must contain the target identity string
   (or `hash:<identity-hash>`). A name denylist is **not** a gate.
3. a clone marker exists in `_migration_meta` (`_id: 'clone-identity'`) with
   `clone: true`, a **non-empty** `token` that matches `MIGRATION_CLONE_TOKEN`,
   **and** an `identity` field equal to the computed target identity. A marker
   **without** a token always fails; a marker **without** an identity fails.
4. `MIGRATION_CLONE_ATTESTATION` is set to an external attestation reference.
5. the configured database name is not a known live/dev name (an **extra**
   blocker, never the sole control).
6. the URI database path and `MONGODB_DB` agree.
7. the three operator assertion flags are recorded:
   `MIGRATION_BACKUP_HASH_VERIFIED=verified`,
   `MIGRATION_DECISIONS_APPROVED=approved` and
   `MIGRATION_DRY_RUN_REVIEWED=reviewed`.

The returned handle exposes **only** `insertMany`, `updateOne`,
`readDocument`, `listCollections` and `close`. It has no delete, drop,
`bulkWrite`, `replaceOne` or raw `Db` surface, and `uniconnect` is a
compile-time constant in `NEVER_WRITABLE_DB_NAMES`, not a configuration value.

The **source** session is opened with
`SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY` (session-level, so a caller
cannot escape by issuing `ROLLBACK` then a write), then
`BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`, then a runtime
assertion on `current_setting('transaction_read_only')`. Caller SQL passes through
a conservative single-statement guard (`sql-guard.mjs`). The raw `pg` client is
never returned; only `select()` is exposed.

**Source access is unavailable by default.** It requires `MIGRATION_SOURCE_ACCESS=enabled`
and an externally provisioned read-only role asserted via
`MIGRATION_SOURCE_READONLY_ROLE=verified`. The role's read-only status **cannot be
verified from static analysis**; it must be confirmed out of band.

Each phase's prerequisite decisions come from a **single source of truth** in
`decisions.mjs` (`PHASE_PREREQUISITES`); `DECISIONS[id].blocks` is derived, so the
two can never disagree. While any prerequisite is OPEN the phase is
`BLOCKED_DECISIONS`; with no verified clone it is `BLOCKED_NO_VERIFIED_CLONE`.
There is **no override flag** and no `PASS` state.

### Plan invariants (enforced, not merely intended)

The reconciler guarantees these on every plan, and `tests/reconcile.test.mjs`
pins each one:

- **Exactly-once classification.** Every record lands in exactly one outcome class;
  per-collection totals equal the record counts.
- **No delete path.** No record ever carries a delete-like outcome.
- **Target-only preservation.** A target-only document is reported as `MATCH` with
  `doc: null` and is never the subject of a write.
- **Every target document is accounted for.** A target document whose source
  counterpart DEFERS for an unrelated reason is still named by that DEFER record
  (`existing`), so it can neither vanish from the plan nor be mistaken for a
  target-only row.
- **Complete source coverage.** Every live source table is classified exactly once as
  READ, DEFERRED or EXCLUDED, each with a reason. `assertCompleteSourceCoverage()`
  fails closed when a table is unclassified, and the four distributed-sync
  infrastructure tables are asserted ABSENT from the target.
- **Referential integrity.** After every planner has run,
  `enforceReferentialIntegrity()` demotes any INSERT/UPDATE whose foreign key
  resolves to neither an existing target `_id` nor a planned `_id`. A planner cannot
  see the other planners' outcomes, so this guarantee is enforced ONCE, centrally.
  The demoted record keeps its intended document (so a dry-run still shows what
  *would* have been written) and carries a precise reason. This fixed a real defect:
  teaching assignments whose staff member was itself DEFERRED previously pointed at
  a `staff-*` document that would never exist.
- **No fabricated identity.** A source-only account with no natural key proposes NO
  `_id` at all. An account that does have one (a `staff_no` or a `roll_no`) gets the
  target's own `user-<natural key>` convention, derived, never guessed.
- **No re-keying.** When a logical record already exists in the target, the planner
  preserves that document's own `_id` instead of minting a second id for the same
  entity. The teaching-assignment planner reconciles on `(term, course, section)`.
- **No lossy CMR insert.** The target's CMR collection permits several rows per
  (course, meeting type) through the deterministic ordinal convention
  (`cmr-<code>-<type>`, `cmr-<code>-<type>-2`, …), and the source database
  enforces a per-course weekly-period total of 4. Every source row is represented
  exactly once; only a genuine TYPE SUBSTITUTION (the target has a type the
  source does not) is HELD, and it is never given a writeable document. Aggregate
  equality is never treated as row-level equality.
- **No derived-field desynchronisation.** A field that duplicates a relationship the
  target also stores elsewhere (`staff.positions[]` vs `staffPositionAssignments`) is
  excluded from the update allowlist, so it cannot be changed on its own.

## What is NOT guaranteed (read this before trusting anything)

- **No verified clone identity.** A marker plus environment variables can never
  prove a database is disposable. `MIGRATION_CLONE_ATTESTATION` is recorded but
  **cannot be verified statically**. The adapter also refuses the live database
  name unconditionally, which is the one control that does not depend on trust.
- **No access control on the pre-image directory.** The store writes BSON files
  with a SHA-256 sidecar and fsyncs them, but filesystem permissions are the
  operator's responsibility; an approved, access-controlled location is still
  required.
- **No rollback engine.** `canDeleteInsert` / `canRestoreUpdate` are pure
  predicates describing what a future, clone-scoped engine *must* prove. A
  full-document hash is **not** compare-and-swap and does **not** protect against
  concurrent writers (the update path therefore performs its own CAS).
- **No backup/restore** has been performed or verified.
- **The source read-only role is asserted, not proven.** The live role has 31
  table grants and 0 write grants, and every session sets
  `transaction_read_only`; the role's out-of-band provisioning is still an
  operator assertion.

## Update path (separately reviewed, fail-closed)

`update-executor.mjs` implements the update capability WITHOUT weakening the
insert-only executor. An update is executable **only** when all of these hold:

1. the collection is allowlisted (same policy source as inserts),
2. every changed field is in `UPDATE_ALLOWLIST` for that collection
   (`_id`, `passwordHash` and operator keys are never permitted),
3. the record carries a verified identity (`existingId`),
4. a **lossless pre-image** of the live document exists, and
5. a compare-and-swap on the recorded pre-state passes at write time.

`pre-image-store.mjs` provides a lossless, durable pre-image store (BSON
round-trip, fsync on the file and its directory, SHA-256 sidecar, write-then-read-
back verification, tamper/truncation detection, `restore()`). `runUpdates()`
**requires** a verifier and refuses to write when it is absent; it verifies the
pre-image *and* the compare-and-swap pre-state before every single `updateOne`.
The planned count is **69 reviewed updates**; they are executable only after
D5_D10, D6 and the related decisions are approved. Redacted output is never
accepted as a pre-image. `runUpdates()` has no delete operation and can never
express one.

## Commands

```bash
node scripts/migration/cli.mjs status            # environment + capabilities + gates (no DB)
node scripts/migration/cli.mjs decisions
node scripts/migration/cli.mjs bridges           # crosswalks + non-unique bridge keys
node scripts/migration/cli.mjs capabilities      # what is blocked, and why
node scripts/migration/cli.mjs plan --phase P3

# database-touching commands need the env file, and reconcile/dry-run are READ-ONLY:
node --env-file=.env.local --env-file=.env.migration.local scripts/migration/cli.mjs verify --connect
node --env-file=.env.local --env-file=.env.migration.local scripts/migration/cli.mjs reconcile
node --env-file=.env.local --env-file=.env.migration.local scripts/migration/cli.mjs reconcile-plan
node --env-file=.env.local --env-file=.env.migration.local scripts/migration/cli.mjs migrate-batch --collection users --dry-run
node --env-file=.env.local --env-file=.env.migration.local scripts/migration/cli.mjs migrate-updates --collection users --dry-run
```

`reconcile-plan` reads both sides (read-only) and prints the exact INSERT / MATCH /
UPDATE / CONFLICT / DEFER classification for every source record, plus the
executable-operation split and update-path readiness. It writes nothing.

`migrate-batch` and `migrate-updates` are the **only** write commands. They
require `--collection`, refuse to run without a verified clone, and fail closed
with `WRITE_BLOCKED` (exit 2) when any gate condition is missing. The live
database `uniconnect` is refused before a connection is opened. Use `--dry-run`
first; a dry run performs the same planning and prerequisite checks but writes
nothing. Neither command can delete a document.

## Provisioning a disposable clone (operator action, not done here)

1. Create a **separate** MongoDB instance/database, e.g. `uniconnect_clone`, and
   restore a backup of the app database into it.
2. Mark it as a clone (required, and still insufficient on its own):

   ```js
   // in mongosh, against the CLONE only
   db._migration_meta.insertOne({
     _id: 'clone-identity',
     clone: true,
     token: '<your MIGRATION_CLONE_TOKEN>',
     identity: '<the identity string printed by `verify` or `status`>',
     markedAt: new Date(),
   })
   ```

3. Export the connection string as `MONGODB_URI` (+ `MONGODB_DB=uniconnect_clone`),
   set `MIGRATION_CLONE_TOKEN`, set `MIGRATION_CLONE_ATTESTATION` to an external
   record, and set `MIGRATION_ALLOWED_TARGET_IDS` to the printed identity.
4. Provide the source via `NEON_DATABASE_URL` and a **read-only role** asserted by
   `MIGRATION_SOURCE_READONLY_ROLE=verified`.
5. Only then may P0 (backup **and verified restore**) be rehearsed. Until a clone
   rehearsal succeeds, rollback remains **unproven**.

## Layout

| File | Purpose |
| --- | --- |
| `decisions.mjs` | Decision register + the single source of truth for phase prerequisites; 5 APPROVED, 9 OPEN, D9 stale. |
| `config.mjs` | Target identity, live-database refusal, clone evidence, the write gate, capability reporting. |
| `source.mjs` | Read-only PostgreSQL (Neon) session; fail-closed, `select()` only. |
| `sql-guard.mjs` | Conservative single-statement SQL guard (defence in depth, not a proof). |
| `target.mjs` | The reviewed read-only MongoDB factory **and** `openTargetWritable()`, the only gated write surface. |
| `manifest.mjs` | Scope-bound run manifest; pre-image capability delegation; rollback predicates. |
| `pre-image-store.mjs` | Durable, lossless BSON pre-image store with checksums, verification and restore. |
| `canonical.mjs` | Deterministic, BSON-type-aware canonicalisation and full-document hashing. |
| `redact.mjs` | Log/diagnostic redaction (never used for restore data). |
| `bridges.mjs` | Crosswalks, per-collection ID policy, baseline labels, implementation status. |
| `derive.mjs` | Pure deterministic derivations: ids (including CMR ordinals), slugs, dates, D1/D2/D4/D5_D10 rules. |
| `reconcile.mjs` | Pure reconciliation engine: identity registry, allowlists, per-collection planners (including the five operational resolvers), `enforceReferentialIntegrity`, `renderPlan`. |
| `read-model.mjs` | The read layer: which source tables / target collections the reconciler loads, the complete source-table inventory, and the excluded-table assertion. |
| `executor.mjs` | Insert-only executor. Updates are UNREPRESENTABLE here, by design. |
| `update-executor.mjs` | Separately reviewed update path. Pre-image-gated, allowlisted, CAS-guarded, fail-closed. |
| `phases.mjs` | Phase definitions; decision wiring derived from `decisions.mjs`. |
| `cli.mjs` | The safe-by-default CLI (`reconcile-plan`, `migrate-batch`, `migrate-updates`). |
| `tests/` | Offline unit tests plus 18 disposable-database integration tests (`node --test`). |

## Tests

The suite lives in `scripts/migration/tests/` and uses Node's built-in runner:

```bash
node --env-file=.env.local --env-file=.env.migration.local --test "scripts/migration/tests/*.test.mjs"
```

Most tests are pure and offline (canonical hashing, redaction, the SQL guard,
target identity, clone evidence, manifest, reconciliation, the CMR representation,
member derivation and the decision register). Twenty tests use a **real
MongoDB** — the adapter's 15 gate tests and the 5 end-to-end executor tests — but
only against disposable databases (`uniconnect_migration_adapter_test`,
`uniconnect_migration_executor_test`), which are dropped after every test. When
`MONGODB_URI` is unset they skip. No test connects to `uniconnect` for writing;
the suite's final check asserts the live target is untouched.
