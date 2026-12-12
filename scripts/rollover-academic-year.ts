// ============================================================================
// scripts/rollover-academic-year.ts
//
// Roll the teaching data forward to the academic year that contains `now`
// (academic years run 1 November – 31 October):
//
//   • adopt/create the regular base term for the current academic year,
//   • copy the previous year's non-cancelled teaching assignments and their
//     combined-class groups (member ids are remapped),
//   • set the current year ACTIVE, the next year UPCOMING, earlier years
//     INACTIVE.
//
// Usage:
//   npm run academic-year:rollover
//   npm run academic-year:rollover -- --dry-run
//   npm run academic-year:rollover -- --date=2027-11-02
//
// The operation is idempotent. `--dry-run` performs no writes.
// ============================================================================

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { loadEnvConfig } = require('@next/env') as typeof import('@next/env');
loadEnvConfig(process.cwd(), process.env.NODE_ENV !== 'production');

import { MongoClient } from 'mongodb';
import { rolloverAcademicYear } from '../lib/academic-year.ts';
import { validateDbConfig } from '../lib/db-config.mjs';

function argumentValue(name: string): string | null {
  const prefix = `${name}=`;
  const found = process.argv.slice(2).find((arg) => arg.startsWith(prefix));
  return found ? found.slice(prefix.length) : null;
}

const dryRun = process.argv.slice(2).includes('--dry-run');
const dateArg = argumentValue('--date');
const when = dateArg ? new Date(`${dateArg}T12:00:00`) : new Date();

if (Number.isNaN(when.getTime())) {
  console.error(`Invalid --date value: ${dateArg} (expected YYYY-MM-DD)`);
  process.exit(1);
}

const guard = validateDbConfig();
if (!guard.ok) {
  console.error(guard.message);
  process.exit(1);
}

const uri = process.env.MONGODB_URI;
if (!uri) {
  console.error('MONGODB_URI is not set (see .env.local)');
  process.exit(1);
}
const dbName = process.env.MONGODB_DB;
if (!dbName) {
  console.error('MONGODB_DB is not set (see .env.local)');
  process.exit(1);
}

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15_000 });
try {
  await client.connect();
  const report = await rolloverAcademicYear(client.db(dbName), when, { dryRun });

  console.log(`academic-year rollover${report.dryRun ? ' (dry run)' : ''}`);
  console.log(`  database:            ${dbName}`);
  console.log(`  effective date:      ${when.toISOString().slice(0, 10)}`);
  console.log(`  target academic year: ${report.targetAcademicYear}`);
  console.log(`  base term:           ${report.targetTermId}`);
  console.log(
    `  base term action:    ${report.baseTermCreated ? 'created' : report.baseTermAdopted ? 'adopted' : 'existing'}` +
      `${report.baseTermDatesUpdated ? ' (dates updated)' : ''}`,
  );
  console.log(`  source term:         ${report.sourceTermId ?? '(none)'}`);
  console.log(
    `  assignments copied:  ${report.assignmentsCopied}` +
      `${report.assignmentsAlreadyPresent ? ` (${report.assignmentsAlreadyPresent} already present)` : ''}`,
  );
  console.log(`  groups copied:       ${report.groupsCopied}`);
  if (report.groupsSkippedEmpty > 0) {
    console.log(`  groups skipped:      ${report.groupsSkippedEmpty} (no copyable members)`);
  }
  if (report.statusChanges.length > 0) {
    console.log(`  status changes:      ${report.statusChanges.length}`);
    for (const change of report.statusChanges) {
      console.log(`    ${change.termId}: ${change.from ?? '(none)'} -> ${change.to}`);
    }
  } else {
    console.log('  status changes:      none');
  }
  for (const note of report.notes) console.log(`  note: ${note}`);

  if (report.dryRun) console.log('\nNo writes performed (--dry-run).');
} catch (error) {
  console.error('Academic-year rollover failed:', error);
  process.exitCode = 1;
} finally {
  await client.close();
}
