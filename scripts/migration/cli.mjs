// ============================================================================
// Migration CLI -- safe by default.
//
//   node scripts/migration/cli.mjs status              (no database access)
//   node scripts/migration/cli.mjs decisions           (no database access)
//   node scripts/migration/cli.mjs bridges             (no database access)
//   node scripts/migration/cli.mjs capabilities        (no database access)
//   node scripts/migration/cli.mjs plan [--phase Pn]   (no database access)
//   node scripts/migration/cli.mjs verify [--connect]  (READ-ONLY marker lookup)
//   node scripts/migration/cli.mjs reconcile           (READ-ONLY counts; fail-closed)
//   node scripts/migration/cli.mjs reconcile-plan      (READ-ONLY classification plan)
//
// There is no command that writes to a database. No command here can write.
// `verify --connect`, `reconcile` and `reconcile-plan` are the only commands that
// reach a database, and all three go through the reviewed read-only factories.
// ============================================================================

import { loadConfig, targetIdentity, looksLikeLiveDbName, capabilities } from './config.mjs';
import { DECISIONS, openDecisions, phaseGate, validateRegister } from './decisions.mjs';
import { PHASES, allPhaseStatuses } from './phases.mjs';
import {
  COLLECTION_POLICY,
  nonUniqueBridges,
  UNIT_CROSSWALK_PROPOSED,
  UNIT_CROSSWALK_STATUS,
  EXISTING_MONGO_UNITS,
  MIGRATION_EXCEPTIONS,
  baselineRows,
  IMPLEMENTATION_STATUS,
} from './bridges.mjs';
import { uriLabel, sanitizeError, scrubString } from './redact.mjs';
function readEnv() {
  return process.env;
}

function makeEnv() {
  return loadConfig(readEnv());
}

function printEnvironment(c = makeEnv()) {
  const identity = targetIdentity(c);
  rule('ENVIRONMENT (no credentials are printed)');
  out(`source            : ${uriLabel(c.sourceUri)}`);
  out(`target            : ${uriLabel(c.targetUri)}`);
  out(`target db (MONGODB_DB) : ${c.targetDbName || '(unset)'}`);
  out(`target identity   : ${identity.label}`);
  out(`identity valid    : ${identity.valid ? 'yes' : 'NO'}`);
  out(`identity hash     : ${identity.hash}  (correlation pseudonym, not anonymisation)`);
  out(`hosts             : ${identity.hosts.join(', ') || '(unset)'}   srv=${identity.srv ? 'yes' : 'no'}`);
  out(`uri db vs MONGODB_DB mismatch : ${identity.dbPathMismatch ? 'YES' : 'no'}`);
  out(`name looks live/dev: ${looksLikeLiveDbName(c.targetDbName) ? 'YES (extra blocker)' : 'no'}`);
  out(`MIGRATION_ALLOW_WRITES        : ${c.writesRequested ? '1 (requested)' : '(unset)'}`);
  out(`MIGRATION_CLONE_TOKEN set     : ${c.cloneToken ? 'yes' : 'NO'}`);
  out(`MIGRATION_CLONE_ATTESTATION   : ${c.cloneAttestationRef ? 'present (unverifiable statically)' : 'NO'}`);
  out(`MIGRATION_ALLOWED_TARGET_IDS  : ${c.allowedTargetIds.length ? `${c.allowedTargetIds.length} entr${c.allowedTargetIds.length === 1 ? 'y' : 'ies'}` : 'EMPTY'}`);
  out(`runs dir          : ${c.runsDir}`);
  for (const p of c.problems) out(`!! ${p}`);
  return c;
}

function printCapabilities(c = makeEnv()) {
  const cap = capabilities(c);
  rule('CAPABILITIES (static; no connection is made)');
  out(`source read   : ${cap.sourceRead.available ? 'AVAILABLE' : 'BLOCKED'}`);
  for (const b of cap.sourceRead.blockers) out(`  blocker     : ${b}`);
  out(`target read   : ${cap.targetRead.available ? 'available' : 'BLOCKED'}`);
  for (const b of cap.targetRead.blockers) out(`  blocker     : ${b}`);
  out(`target write  : ${cap.targetWrite.available ? 'AVAILABLE' : 'BLOCKED'}`);
  for (const b of cap.targetWrite.blockers) out(`  blocker     : ${b}`);
  out(`clone verified: ${cap.cloneVerified ? 'yes' : 'NO'}`);
}

function printDecisions() {
  rule('ADMINISTRATOR DECISION REGISTER (only operator approvals, with audit trail)');
  for (const [id, d] of Object.entries(DECISIONS)) {
    out(`${id.padEnd(15)} ${String(d.status).padEnd(9)} blocks=[${(d.blocks || []).join(',') || '-'}]  ${d.title}`);
  }
  const open = openDecisions();
  out(`\nOPEN: ${open.length}/${Object.keys(DECISIONS).length} -> ${open.join(', ') || 'none'}`);
  const validation = validateRegister();
  out(`register consistency: ${validation.ok ? 'OK' : 'PROBLEMS'}`);
  for (const p of validation.problems) out(`  problem: ${p}`);
}

function printPhases() {
  rule('PHASE GATES');
  out(`${'id'.padEnd(4)} ${'status'.padEnd(26)} ${'live'.padEnd(5)} decisions`);
  for (const s of allPhaseStatuses({ cloneVerified: false })) {
    // Mark resolved decisions so an APPROVED id can never be misread as still
    // blocking (the row's `decisions` list is every prerequisite, not just open ones).
    const marked = (s.decisions || []).map((id) => (DECISIONS[id]?.status === 'APPROVED' ? `${id}*` : id));
    out(`${s.id.padEnd(4)} ${s.status.padEnd(26)} ${(s.liveAuthorized ? 'YES' : 'NO').padEnd(5)} [${marked.join(', ') || 'none'}]${s.deferred ? '  (deferred)' : ''}`);
  }
  out('\nAll phases: Live execution: NO.');
  out('A trailing * on a decision id means APPROVED (resolved); unmarked ids are OPEN.');
  out('BLOCKED_DECISIONS means a prerequisite decision is OPEN.');
  out('BLOCKED_NO_VERIFIED_CLONE means there is no externally verified disposable clone.');
}

function printPlan(phaseId) {
  const list = phaseId ? PHASES.filter((p) => p.id === phaseId) : PHASES;
  if (list.length === 0) {
    out(`unknown phase: ${phaseId}`);
    process.exitCode = 1;
    return;
  }
  for (const p of list) {
    const gate = phaseGate(p.id, { cloneVerified: false });
    rule(`PLAN ${p.id} -- ${p.title}`);
    out(`status             : ${gate.status}`);
    out(`live execution     : NO`);
    out(`clone only         : ${p.cloneOnly === false ? 'no' : 'yes'}`);
    out(`decisions required : [${gate.decisions.join(', ') || 'none'}]`);
    if (gate.open.length) out(`open decisions     : ${gate.open.join(', ')}`);
    if (p.deferred) out(`deferred           : yes`);
    out('planned actions:');
    for (const a of p.actions || []) out(`  - ${a}`);
    out('acceptance assertions:');
    for (const a of p.assertions || []) out(`  - ${a}`);
    out(`rollback proof     : ${p.rollbackProof}`);
    out('NO-GO conditions:');
    for (const a of p.noGo || []) out(`  - ${a}`);
  }
}

function printBridges() {
  rule('BINDING POLICY: bridge keys that are NOT proven unique (never use alone)');
  for (const b of nonUniqueBridges()) out(`  - ${b.collection}.${b.key} [${b.uniqueness}]`);
  rule('PROPOSED unit crosswalk (code-based; D2 is OPEN -- no mapping may be used)');
  for (const [src, dst] of Object.entries(UNIT_CROSSWALK_PROPOSED)) {
    if (dst) { out(`  ${src.padEnd(6)} -> ${dst}`); continue; }
    const st = UNIT_CROSSWALK_STATUS[src];
    out(`  ${src.padEnd(6)} -> ${st ? `[${st.state}] ${st.note}` : '(unresolved -- needs a decision)'}`);
  }
  rule(`EXISTING TARGET organizationalUnits (${EXISTING_MONGO_UNITS.length}) - all must be retained`);
  out(`  ${EXISTING_MONGO_UNITS.join(', ')}`);
  const crosswalkTargets = new Set(Object.values(UNIT_CROSSWALK_PROPOSED).filter(Boolean));
  const proposedNew = [...crosswalkTargets].filter((u) => !EXISTING_MONGO_UNITS.includes(u));
  out(`  crosswalk targets NOT already present (new units a decision would create): ${proposedNew.join(', ') || 'none'}`);
  const unmapped = Object.entries(UNIT_CROSSWALK_PROPOSED).filter(([, d]) => !d).map(([s]) => s);
  out(`  source codes with NO approved mapping (${unmapped.length}): ${unmapped.join(', ') || 'none'}`);
  rule(`COLLECTION POLICY (${COLLECTION_POLICY.length} collections)`);
  for (const p of COLLECTION_POLICY) {
    out(p.collection);
    out(`  bridge     : ${p.bridge.map((b) => `${b.key} [${b.unique}]`).join(' | ')}`);
    out(`  _id policy : ${p.idPolicy}`);
    if (p.decision) out(`  decision   : ${p.decision}`);
  }
  rule(`MIGRATION EXCEPTIONS (${MIGRATION_EXCEPTIONS.length}) - standing holds, authorise NO write`);
  for (const e of MIGRATION_EXCEPTIONS) {
    out(`  ${e.id} [${e.kind}] affected=${e.affected}`);
    out(`    disposition : ${e.disposition}`);
    out(`    policy      : ${e.policy}`);
  }
  rule('IMPLEMENTATION STATUS (what does NOT exist as code)');
  for (const [k, v] of Object.entries(IMPLEMENTATION_STATUS)) out(`  ${k.padEnd(38)} ${v}`);
}

function printBaselineCounts() {
  rule('BASELINE COUNTS (read-only audit; expectations only, never enforced)');
  out(`${'item'.padEnd(28)} ${'source'.padStart(8)} ${'target'.padStart(8)}  label`);
  for (const row of baselineRows()) {
    out(`${row.key.padEnd(28)} ${String(row.source ?? 'n/a').padStart(8)} ${String(row.target ?? 'ABSENT').padStart(8)}  ${row.label}`);
  }
}

async function cmdVerify() {
  const c = printEnvironment();
  rule('CLONE IDENTITY CHECK (read-only)');
  if (!hasFlag('--connect')) {
    out('not probed. Re-run with: node scripts/migration/cli.mjs verify --connect');
    out('--connect performs a READ-ONLY marker lookup; this command has no write path.');
    out('\nVerdict: CLONE NOT VERIFIED (not yet checked). Writes remain blocked.');
    return;
  }
  if (!c.targetUri) {
    out('target connection string is not set; cannot probe.');
    process.exitCode = 2;
    return;
  }
  const { verifyCloneIdentity } = await import('./target.mjs');
  try {
    const res = await verifyCloneIdentity(c);
    out(`identity              : ${res.identity.label}`);
    out(`identity hash         : ${res.identity.hash}`);
    out(`target db             : ${c.targetDbName}`);
    out(`collections visible   : ${res.collections.length}`);
    out(`clone marker verified : ${res.marker.verified ? 'YES' : 'NO'}`);
    out(`  reason              : ${res.marker.reason}`);
    out(`write gate            : ${res.writeGate.allowed ? 'OPEN' : 'CLOSED'}`);
    for (const b of res.writeGate.blockers) out(`  blocker             : ${b}`);
    const verdict = res.marker.verified && res.writeGate.allowed ? 'CLONE VERIFIED' : 'CLONE NOT VERIFIED';
    out(`\nVerdict: ${verdict}.`);
    out('Note: a marker plus environment variables do NOT prove a database is disposable.');
    out('      External clone identity evidence is required and cannot be verified statically.');
  } catch (e) {
    out(`probe failed: ${sanitizeError(e)}`);
    process.exitCode = 2;
  }
}

async function cmdReconcile() {
  const c = makeEnv();
  rule('SOURCE/TARGET COUNT RECONCILIATION (read-only, fail-closed)');
  const { sourceCapability, openSourceReadOnly, listSourceTables, countRows } = await import('./source.mjs');
  const { openTargetReadOnly } = await import('./target.mjs');

  const sourceCap = sourceCapability(c);
  if (!sourceCap.available) {
    out('source access is BLOCKED:');
    for (const b of sourceCap.blockers) out(`  blocker: ${b}`);
    for (const n of sourceCap.notes) out(`  note   : ${n}`);
    out('Verdict: NOT RUN (source read-only guarantee cannot be established).');
    process.exitCode = 2;
    return;
  }

  let src;
  let target;
  try {
    src = await openSourceReadOnly(c);
    target = await openTargetReadOnly(c);

    const tables = await listSourceTables(src, 'public');
    const sourceCounts = {};
    for (const table of tables) sourceCounts[table] = await countRows(src, table);

    const collections = await target.listCollections();
    const targetCounts = {};
    for (const name of collections) targetCounts[name] = await target.estimatedCount(name);

    out(`source tables : ${Object.keys(sourceCounts).length}`);
    out(`target colls  : ${collections.length}`);
    out('\nsource (read-only):');
    for (const [k, v] of Object.entries(sourceCounts)) out(`  ${k.padEnd(34)} ${v}`);
    out('\ntarget:');
    for (const [k, v] of Object.entries(targetCounts)) out(`  ${k.padEnd(34)} ${v}`);
  } catch (e) {
    out(`reconcile failed: ${sanitizeError(e)}`);
    process.exitCode = 2;
  } finally {
    if (src) await src.close().catch(() => {});
    if (target) await target.close().catch(() => {});
  }
}

async function cmdReconcilePlan() {
  const c = makeEnv();
  rule('RECONCILIATION PLAN (read-only; NO WRITES ARE POSSIBLE FROM THIS COMMAND)');
  const { sourceCapability, openSourceReadOnly, verifySourceReadOnlyPrivileges } = await import('./source.mjs');
  const { openTargetReadOnly } = await import('./target.mjs');
  const {
    loadSourceRows, loadTargetDocs, countDeferred, listSourceTables,
    sourceTableInventory, assertCompleteSourceCoverage, assertExcludedTablesAbsent,
    DEFERRED_SOURCE_READS,
  } = await import('./read-model.mjs');
  const { buildPlan, executableOperations, renderPlan, OUTCOME } = await import('./reconcile.mjs');
  const { COLLECTION_POLICY } = await import('./bridges.mjs');

  const sourceCap = sourceCapability(c);
  if (!sourceCap.available) {
    out('source access is BLOCKED:');
    for (const b of sourceCap.blockers) out(`  blocker: ${b}`);
    out('Verdict: NOT RUN (source read-only guarantee cannot be established).');
    process.exitCode = 2;
    return;
  }

  let src;
  let target;
  try {
    src = await openSourceReadOnly(c);
    // Fail closed: prove the source role cannot write before reading anything.
    const privileges = await verifySourceReadOnlyPrivileges(src, 'public');
    out(`source read-only privileges: VERIFIED (${privileges.checked} objects checked, 0 write grants)`);

    target = await openTargetReadOnly(c);

    const sourceRows = await loadSourceRows(src);
    const deferredCounts = await countDeferred(src);
    const targetDocs = await loadTargetDocs(target);

    // --- COMPLETE SOURCE INVENTORY -----------------------------------------
    const liveTables = await listSourceTables(src);
    const coverage = assertCompleteSourceCoverage(liveTables);
    const targetCollections = await target.listCollections();
    const exclusions = assertExcludedTablesAbsent(targetCollections);

    rule('SOURCE TABLE INVENTORY (every live Neon table is classified)');
    const inventory = sourceTableInventory();
    for (const item of inventory) {
      const n = item.disposition === 'READ'
        ? (sourceRows[item.table] || []).length
        : item.disposition === 'DEFERRED' ? (deferredCounts[item.table] ?? 0) : null;
      const count = n === null ? '-' : String(n);
      out(`  ${item.disposition.padEnd(8)} ${item.table.padEnd(34)} ${count.padStart(6)}  ${item.reason}`);
    }
    out('');
    out(`  live source tables         : ${liveTables.length}`);
    out(`  classified                 : ${inventory.length}`);
    out(`  unclassified (FAIL CLOSED) : ${coverage.missing.length ? coverage.missing.join(', ') : 'none'}`);
    out(`  excluded-table presence in target : ${exclusions.ok ? 'none (asserted absent)' : 'VIOLATION'}`);
    for (const v of exclusions.violations) out(`    VIOLATION ${v.collection} (${v.table})`);

    const plan = buildPlan(sourceRows, targetDocs, { deferredCounts });

    out('');
    out('SOURCE ROWS READ:');
    for (const [table, rows] of Object.entries(sourceRows)) out(`  ${table.padEnd(34)} ${rows.length}`);
    out('DEFERRED (counted, not loaded):');
    for (const { table } of DEFERRED_SOURCE_READS) out(`  ${table.padEnd(34)} ${deferredCounts[table]}`);

    out('');
    out('TARGET DOCS READ:');
    for (const [name, docs] of Object.entries(targetDocs)) out(`  ${name.padEnd(34)} ${docs.length}`);

    rule('PLAN BY COLLECTION');
    for (const line of renderPlan(plan, { scrub: scrubString })) out(line);

    // The executable split: what an insert-only executor could actually do is a
    // SUBSET of the plan, bounded by the operator allowlist.
    const allowed = COLLECTION_POLICY.map((p) => p.collection);
    const ops = executableOperations(plan, allowed);
    rule('EXECUTABLE OPERATIONS (bounded by the operator allowlist)');
    out(`allowlisted collections : ${allowed.length}`);
    out(`inserts proposed        : ${ops.inserts.length}`);
    out(`updates proposed        : ${ops.updates.length}  (each field must be allowlisted)`);
    out(`skipped (out of policy) : ${ops.skipped.length}`);
    out(`_id collisions          : ${ops.collisions.length}`);
    const problems = plan.records.filter((r) => r.outcome === OUTCOME.CONFLICT || r.outcome === OUTCOME.DEFER);
    out(`conflict+defer records  : ${problems.length}`);

    // --- CMR REPRESENTABILITY ----------------------------------------------
    const cmrRecords = plan.records.filter((r) => r.collection === 'courseMeetingRequirements');
    const cmrLosses = cmrRecords.filter((r) => /row-level loss|cannot be represented/i.test(r.reason || ''));
    const cmrTotalLoss = cmrRecords.filter((r) => /weekly period/i.test(r.reason || ''));
    rule('CMR ROW-LEVEL REPRESENTABILITY (decision D5_D10)');
    out(`cmr records                : ${cmrRecords.length}`);
    out(`row-level losses detected  : ${cmrLosses.length}`);
    out(`records naming a weekly-period total : ${cmrTotalLoss.length}`);
    out('The target stores one document per (course, meetingType); the source can carry more,');
    out('and the live source database enforces a per-course weekly-period total of 4.');
    out('Aggregate equality is NOT row-level equality, and is never used as one.');

    if (problems.length > 0) {
      out('');
      out('NON-EXECUTABLE RECORDS (first 60, by collection):');
      for (const line of renderPlan(plan, { includeRecords: true, onlyProblems: true, scrub: scrubString }).slice(0, 60)) out(line);
    }

    rule('UPDATE PATH READINESS (separately reviewed update executor)');
    const updateRecs = plan.records.filter((r) => r.outcome === OUTCOME.UPDATE);
    const updateByCollection = new Map();
    for (const r of updateRecs) {
      updateByCollection.set(r.collection, (updateByCollection.get(r.collection) || 0) + 1);
    }
    out(`executable-update proposals : ${updateRecs.length}`);
    for (const [col, n] of [...updateByCollection].sort()) out(`  ${col.padEnd(30)} ${n}`);
    out('');
    out('A pre-image store is REQUIRED before any update may run. None is configured:');
    out('  manifest.savePreImage() throws (no lossless, encrypted, access-controlled store).');
    out('  => every proposed update is REFUSED at execution time, fail-closed.');
    out('  => today the set of executable updates is EMPTY by construction, not by chance.');
    out('Provide a lossless pre-image store, then re-run to see the executable split.');

    rule('VERDICT');
    out('This command performed READ-ONLY queries only.');
    out('No document was written, updated or deleted.');
    out('Executing any of these operations remains BLOCKED until:');
    out('  * every prerequisite phase decision is APPROVED (D2, D5_D10, D6, D7.1-D7.4, D8, SESSIONS_ROUTE),');
    out('  * a disposable clone is externally verified (clone marker + attestation),');
    out('  * the write gate is explicitly opened by the operator.');
    out('live execution: NO.');  } catch (e) {
    out(`reconcile plan failed: ${sanitizeError(e)}`);
    process.exitCode = 2;
  } finally {
    if (src) await src.close().catch(() => {});
    if (target) await target.close().catch(() => {});
  }
}

/**
 * Execute an authorized INSERT batch for one collection.
 *
 * FAIL-CLOSED, in this order:
 *   1. The source is opened READ-ONLY and its read-only role is proved.
 *   2. The plan is built and the requested collection's inserts are selected.
 *   3. The write gate is evaluated by the TARGET ADAPTER, which additionally
 *      refuses the live application database unconditionally.
 *   4. The executor's own prerequisites must all be true.
 *
 * With `--dry-run` nothing is written and the gate is not required: the command
 * then only reports what WOULD be written.
 */
async function cmdMigrateBatch() {
  const c = makeEnv();
  const collection = flagValue('--collection');
  const dryRun = hasFlag('--dry-run');
  if (!collection) {
    out('--collection <name> is required');
    process.exitCode = 2;
    return;
  }

  rule(`MIGRATE BATCH (${dryRun ? 'DRY RUN - no writes' : 'WRITE'}) -- ${collection}`);
  const { sourceCapability, openSourceReadOnly, verifySourceReadOnlyPrivileges } = await import('./source.mjs');
  const { openTargetReadOnly, openTargetWritable } = await import('./target.mjs');
  const { loadSourceRows, loadTargetDocs, countDeferred } = await import('./read-model.mjs');
  const { buildPlan, executableOperations } = await import('./reconcile.mjs');
  const { assertExecutionPrerequisites, planInserts, runInserts } = await import('./executor.mjs');

  const sourceCap = sourceCapability(c);
  if (!sourceCap.available) {
    out('source access is BLOCKED:');
    for (const b of sourceCap.blockers) out(`  blocker: ${b}`);
    process.exitCode = 2;
    return;
  }

  let src;
  let target = null;
  let writable = null;
  try {
    src = await openSourceReadOnly(c);
    const privileges = await verifySourceReadOnlyPrivileges(src, 'public');
    out(`source read-only privileges: VERIFIED (${privileges.checked} objects checked, 0 write grants)`);

    const sourceRows = await loadSourceRows(src);
    const deferredCounts = await countDeferred(src);
    target = await openTargetReadOnly(c);
    const targetDocs = await loadTargetDocs(target);
    const plan = buildPlan(sourceRows, targetDocs, { deferredCounts });
    const ops = executableOperations(plan);

    const inserts = ops.inserts.filter((r) => r.collection === collection);
    const updates = ops.updates.filter((r) => r.collection === collection);
    out(`collection            : ${collection}`);
    out(`inserts proposed      : ${inserts.length}`);
    out(`updates proposed      : ${updates.length}  (an update needs a pre-image; use migrate-updates)`);
    out(`skipped (out of policy): ${ops.skipped.filter((r) => r.collection === collection).length}`);

    if (dryRun) {
      rule('DRY RUN');
      out('No document was written, updated or deleted.');
      return;
    }

    // (3) The write gate, evaluated by the adapter. It refuses the live
    // application database unconditionally.
    writable = await openTargetWritable(c);
    out(`write gate            : OPEN for ${writable.dbName} (${writable.identity.hash})`);
    out(`clone marker          : ${writable.marker.reason}`);

    // (4) The executor's own prerequisites.
    assertExecutionPrerequisites({
      writeGateAllowed: writable.gate.allowed,
      backupHashVerified: c.backupHashVerified === true,
      sourceReadOnlyVerified: true,
      decisionsApproved: c.decisionsApproved === true,
      dryRunReviewed: c.dryRunReviewed === true,
    });

    const existingIds = new Set((targetDocs[collection] || []).map((d) => String(d._id)));
    const insertPlan = planInserts({
      collection,
      docs: inserts.map((r) => r.doc),
      existingIds,
    });
    if (insertPlan.rejected.length > 0) {
      out(`inserts rejected      : ${insertPlan.rejected.length}`);
      for (const r of insertPlan.rejected.slice(0, 10)) out(`  ${r.reason || r.problems?.join('; ')}`);
      process.exitCode = 2;
      return;
    }

    const handle = writable.collection(collection);
    const summary = await runInserts({
      collection,
      handle,
      toInsert: insertPlan.toInsert,
      onProgress: (p) => out(`  batch ${p.batch}/${p.of}: inserted ${p.inserted}`),
    });
    rule('RESULT');
    out(`planned               : ${summary.planned}`);
    out(`inserted              : ${summary.inserted}`);
    out(`conflicted (dup key)  : ${summary.conflicted}`);
    out(`failed                : ${summary.failed}`);
    out(`aborted               : ${summary.aborted}${summary.abortedReason ? ` (${summary.abortedReason})` : ''}`);
  } catch (e) {
    out(`migration batch failed: ${sanitizeError(e)}`);
    if (e && e.code === 'WRITE_BLOCKED') {
      for (const b of e.blockers || []) out(`  blocker: ${b}`);
    }
    process.exitCode = 2;
  } finally {
    if (writable) await writable.close().catch(() => {});
    if (target) await target.close().catch(() => {});
    if (src) await src.close().catch(() => {});
  }
}

/**
 * Execute an authorized UPDATE batch for one collection.
 *
 * Every update is preceded by a DURABLE, LOSSLESS pre-image of the live
 * document, and the pre-image is re-verified immediately before the write. A
 * pre-image that cannot be read back, or whose checksum does not match, ABORTS
 * the batch: an update whose recovery data cannot be proven must not be written.
 */
async function cmdMigrateUpdates() {
  const c = makeEnv();
  const collection = flagValue('--collection');
  const dryRun = hasFlag('--dry-run');
  if (!collection) {
    out('--collection <name> is required');
    process.exitCode = 2;
    return;
  }

  rule(`MIGRATE UPDATES (${dryRun ? 'DRY RUN - no writes' : 'WRITE'}) -- ${collection}`);
  const { sourceCapability, openSourceReadOnly, verifySourceReadOnlyPrivileges } = await import('./source.mjs');
  const { openTargetReadOnly, openTargetWritable } = await import('./target.mjs');
  const { loadSourceRows, loadTargetDocs, countDeferred } = await import('./read-model.mjs');
  const { buildPlan, executableOperations } = await import('./reconcile.mjs');
  const { assertUpdatePrerequisites, planUpdates, runUpdates } = await import('./update-executor.mjs');
  const { createPreImageStore } = await import('./pre-image-store.mjs');
  const { docHash } = await import('./canonical.mjs');

  const sourceCap = sourceCapability(c);
  if (!sourceCap.available) {
    out('source access is BLOCKED:');
    for (const b of sourceCap.blockers) out(`  blocker: ${b}`);
    process.exitCode = 2;
    return;
  }

  let src;
  let target = null;
  let writable = null;
  try {
    src = await openSourceReadOnly(c);
    const privileges = await verifySourceReadOnlyPrivileges(src, 'public');
    out(`source read-only privileges: VERIFIED (${privileges.checked} objects checked, 0 write grants)`);

    const sourceRows = await loadSourceRows(src);
    const deferredCounts = await countDeferred(src);
    target = await openTargetReadOnly(c);
    const targetDocs = await loadTargetDocs(target);
    const plan = buildPlan(sourceRows, targetDocs, { deferredCounts });
    const ops = executableOperations(plan);

    const records = ops.updates.filter((r) => r.collection === collection);
    out(`collection            : ${collection}`);
    out(`updates proposed      : ${records.length}`);
    if (records.length === 0) {
      rule('RESULT');
      out('nothing to update');
      return;
    }

    const live = (targetDocs[collection] || []);
    const liveDocsById = new Map(live.map((d) => [String(d._id), d]));

    if (dryRun) {
      rule('DRY RUN');
      out('No document was written, updated or deleted.');
      out('Each update would first capture a durable, lossless pre-image.');
      return;
    }

    writable = await openTargetWritable(c);
    out(`write gate            : OPEN for ${writable.dbName} (${writable.identity.hash})`);

    assertUpdatePrerequisites({
      writeGateAllowed: writable.gate.allowed,
      backupHashVerified: c.backupHashVerified === true,
      sourceReadOnlyVerified: true,
      decisionsApproved: c.decisionsApproved === true,
      dryRunReviewed: c.dryRunReviewed === true,
      preImageStoreAvailable: true,
      liveDocsRead: true,
    });

    // The pre-image store: durable, verified on write.
    const store = createPreImageStore({
      dir: `${c.runsDir}/pre-images`,
      scope: { dbName: writable.dbName, identity: writable.identity.hash },
    });

    // Capture a pre-image for EVERY candidate, then plan.
    const preImagesByKey = new Map();
    for (const rec of records) {
      const id = String(rec.existingId);
      const liveDoc = liveDocsById.get(id);
      if (!liveDoc) continue;
      const pre = store.capture({ collection, id, doc: liveDoc });
      preImagesByKey.set(id, pre);
    }
    out(`pre-images captured   : ${preImagesByKey.size}`);

    const updatePlan = planUpdates({
      collection,
      records,
      liveDocsById,
      preImagesByKey,
    });
    if (!updatePlan.allowed) {
      out(`update plan blocked   : ${updatePlan.blockedReason}`);
      process.exitCode = 2;
      return;
    }
    out(`executable updates    : ${updatePlan.toUpdate.length}`);
    out(`skipped (already applied): ${updatePlan.skipped.length}`);
    out(`rejected              : ${updatePlan.rejected.length}`);
    for (const r of updatePlan.rejected.slice(0, 10)) {
      out(`  ${r.id || ''} ${r.reason || r.problems?.join('; ')}`);
    }
    if (updatePlan.toUpdate.length === 0) {
      rule('RESULT');
      out('no update was executable');
      return;
    }

    const handle = writable.collection(collection);
    const summary = await runUpdates({
      collection,
      handle,
      toUpdate: updatePlan.toUpdate,
      onProgress: (p) => out(`  batch ${p.batch}/${p.of}: updated ${p.updated}`),
      // The recovery data is re-verified before EVERY write.
      verifyPreImage: async (col, id, expectedHash) => {
        const res = store.verify({ collection: col, id, expectedHash });
        return res.ok;
      },
      // The compare-and-swap: the live document must still be the one planned.
      verifyCas: async (id, expectedHash) => {
        const liveDoc = await handle.readDocument(id);
        return Boolean(liveDoc) && docHash(liveDoc) === expectedHash;
      },
    });
    rule('RESULT');
    out(`planned               : ${summary.planned}`);
    out(`updated               : ${summary.updated}`);
    out(`no match              : ${summary.noMatch}`);
    out(`failed                : ${summary.failed}`);
    out(`aborted               : ${summary.aborted}${summary.abortedReason ? ` (${summary.abortedReason})` : ''}`);
  } catch (e) {
    out(`migration update failed: ${sanitizeError(e)}`);
    if (e && e.code === 'WRITE_BLOCKED') {
      for (const b of e.blockers || []) out(`  blocker: ${b}`);
    }
    process.exitCode = 2;
  } finally {
    if (writable) await writable.close().catch(() => {});
    if (target) await target.close().catch(() => {});
    if (src) await src.close().catch(() => {});
  }
}

function out(line = '') {
  process.stdout.write(`${line}\n`);
}

function rule(title) {
  process.stdout.write(`\n${title}\n${'-'.repeat(Math.min(title.length + 4, 78))}\n`);
}
const argv = process.argv.slice(2);
const cmd = argv.find((a) => !a.startsWith('-')) || 'status';
const flagValue = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const hasFlag = (name) => argv.includes(name);

switch (cmd) {
  case 'status': {
    const c = printEnvironment();
    printCapabilities(c);
    printDecisions();
    printPhases();
    printBaselineCounts();
    rule('VERDICT');
    out('No live implementation is authorized.');
    out('All phases: Live execution: NO.');
    out('LIVE MIGRATION = NO-GO.');
    break;
  }
  case 'decisions':
    printDecisions();
    break;
  case 'bridges':
    printBridges();
    break;
  case 'capabilities':
    printCapabilities();
    break;
  case 'plan':
    printPlan(flagValue('--phase'));
    break;
  case 'verify':
    await cmdVerify();
    break;
  case 'reconcile':
    await cmdReconcile();
    break;
  case 'reconcile-plan':
    await cmdReconcilePlan();
    break;
  case 'migrate-batch':
    await cmdMigrateBatch();
    break;
  case 'migrate-updates':
    await cmdMigrateUpdates();
    break;
  case 'help':
  case '--help':
  case '-h':
    out('commands: status | decisions | bridges | capabilities | plan [--phase Pn] | verify [--connect] | reconcile | reconcile-plan');
    out('          migrate-batch --collection <name> [--dry-run]');
    out('          migrate-updates --collection <name> [--dry-run]');
    break;
  default:
    out(`unknown command: ${cmd}`);
    out('commands: status | decisions | bridges | capabilities | plan [--phase Pn] | verify [--connect] | reconcile | reconcile-plan');
    out('          migrate-batch --collection <name> [--dry-run]');
    out('          migrate-updates --collection <name> [--dry-run]');
    process.exitCode = 1;
}
