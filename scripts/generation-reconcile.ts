// ============================================================================
// scripts/generation-reconcile.ts
//
// Orphaned child-record reconciliation for a generation deletion.
//
// Phase 2G.33 identified this limitation: generation deletion removes the
// generation document first, and a process crash before child cleanup may
// leave orphaned rows in classSchedules, classSessions, timetableLocks,
// generationSnapshots, timetableLobbies, and timetableLobbyMembers.
//
// This utility identifies orphaned child records for a specific generation ID
// and reports what it would delete. It defaults to dry-run mode: no documents
// are deleted unless --apply is passed.
//
// Safety contract:
//   • The target database MUST match uniconnect_phase2g3[234]_test_* or be
//     explicitly opted in via GENERATION_DISPATCHER_ALLOW_DB.
//   • uniconnect and uniconnect_clone are always refused.
//   • Published generations are refused (published timetables must not be deleted).
//   • Records referenced by attendance are identified but not deleted.
//   • Only records belonging to the target generation are considered.
//   • Dry-run by default; --apply performs the deletion.
// ============================================================================

import { MongoClient } from 'mongodb';
import {
  assertIsolatedGenerationDbName,
  isIsolatedGenerationDbName,
} from '../lib/generation/indexes.ts';

interface Args {
  generationId: string;
  apply: boolean;
  dryRun: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { generationId: '', apply: false, dryRun: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--generation-id') args.generationId = argv[++i];
    else if (arg === '--apply') args.apply = true;
    else if (arg === '--no-dry-run') args.dryRun = false;
  }
  if (!args.generationId) {
    console.error('generation-reconcile: --generation-id is required');
    process.exit(1);
  }
  args.dryRun = !args.apply;
  return args;
}

function fail(message: string): never {
  console.error(`generation-reconcile: ${message}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const uri = process.env.MONGODB_URI;
  const dbName = process.env.MONGODB_DB;
  if (!uri) fail('MONGODB_URI is not set');
  if (!dbName) fail('MONGODB_DB is not set');

  if (dbName === 'uniconnect' || dbName === 'uniconnect_clone') {
    fail(`refusing to reconcile against protected database '${dbName}'`);
  }
  const isolated = isIsolatedGenerationDbName(dbName);
  if (!isolated && process.env.GENERATION_DISPATCHER_ALLOW_DB !== dbName) {
    fail(
      `database '${dbName}' is not an isolated test database. ` +
        `Set GENERATION_DISPATCHER_ALLOW_DB=${dbName} only after verifying it is safe.`,
    );
  }

  assertIsolatedGenerationDbName(dbName);

  console.info(
    JSON.stringify({
      scope: 'generation-reconcile',
      event: 'starting',
      dbName,
      generationId: args.generationId,
      apply: args.apply,
      dryRun: args.dryRun,
    }),
  );

  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(dbName);

  try {
    // Verify connectivity before doing any work.
    await db.command({ ping: 1 });

    // Load the generation document. Refuse if missing or published.
    const generation = await db
      .collection<{ _id: string; status: string; termId: string; generationAttemptId?: string | null }>('generationSessions')
      .findOne({ _id: args.generationId });

    if (!generation) {
      console.info(
        JSON.stringify({
          scope: 'generation-reconcile',
          event: 'generation_not_found',
          generationId: args.generationId,
        }),
      );
      console.info(
        JSON.stringify({
          scope: 'generation-reconcile',
          event: 'completed',
          deleted: {},
          totalDeleted: 0,
          dryRun: args.dryRun,
        }),
      );
      return;
    }

    if (generation.status === 'PUBLISHED') {
      fail(`generation '${args.generationId}' is PUBLISHED and cannot be reconciled`);
    }

    // Count orphaned child records scoped to this generation.
    const classSchedules = await db
      .collection<{ _id: string }>('classSchedules')
      .countDocuments({ generationId: args.generationId });
    const classSessions = await db
      .collection<{ _id: string }>('classSessions')
      .countDocuments({ generationId: args.generationId });
    const timetableLocks = await db
      .collection<{ _id: string }>('timetableLocks')
      .countDocuments({ generationId: args.generationId });
    const generationSnapshots = await db
      .collection<{ _id: string }>('generationSnapshots')
      .countDocuments({ generationId: args.generationId });
    const timetableLobbies = await db
      .collection<{ _id: string; status?: string }>('timetableLobbies')
      .countDocuments({ generationId: args.generationId });

    // Attendance check: count attendance records that reference this generation
    // directly or via its schedule rows.
    const scheduleIds = await db
      .collection<{ _id: string }>('classSchedules')
      .find({ generationId: args.generationId }, { projection: { _id: 1 } })
      .toArray();
    const attendanceByGeneration = await db
      .collection<{ _id: string }>('attendance')
      .countDocuments({ generationId: args.generationId });
    const attendanceBySchedule = scheduleIds.length > 0
      ? await db
          .collection<{ _id: string }>('attendance')
          .countDocuments({
            scheduleId: { $in: scheduleIds.map((s) => s._id) },
          })
      : 0;
    const attendanceReferenced = attendanceByGeneration + attendanceBySchedule;

    const report = {
      generationId: args.generationId,
      generationStatus: generation.status,
      generationAttemptId: generation.generationAttemptId ?? null,
      orphans: {
        classSchedules,
        classSessions,
        timetableLocks,
        generationSnapshots,
        timetableLobbies,
        timetableLobbyMembers: 0, // resolved below
      },
      attendanceReferenced,
      safeToDelete: attendanceReferenced === 0,
      dryRun: args.dryRun,
    };

    // Resolve lobby member counts for lobbies belonging to this generation.
    const lobbyRows = await db
      .collection<{ _id: string }>('timetableLobbies')
      .find({ generationId: args.generationId }, { projection: { _id: 1 } })
      .toArray();
    if (lobbyRows.length > 0) {
      const lobbyIds = lobbyRows.map((l) => l._id);
      const memberCount = await db
        .collection<{ _id: string }>('timetableLobbyMembers')
        .countDocuments({ lobbyId: { $in: lobbyIds } });
      report.orphans.timetableLobbyMembers = memberCount;
    }

    console.info(
      JSON.stringify({
        scope: 'generation-reconcile',
        event: 'orphan_report',
        ...report,
      }),
    );

    if (!args.apply) {
      console.info(
        JSON.stringify({
          scope: 'generation-reconcile',
          event: 'dry_run_complete',
          message: 'Pass --apply to delete the orphaned records listed above.',
        }),
      );
      return;
    }

    if (!report.safeToDelete) {
      fail(
        `refusing to delete generation '${args.generationId}': ${report.attendanceReferenced} ` +
          'attendance record(s) reference this generation or its schedules',
      );
    }

    // Perform deletion, scoped to this generation only.
    const results: Record<string, number> = {};

    const deleteMany = async (collectionName: string, filter: Record<string, unknown>): Promise<number> => {
      const result = await db.collection(collectionName).deleteMany(filter);
      return result.deletedCount;
    };

    results.classSchedules = await deleteMany('classSchedules', { generationId: args.generationId });
    results.classSessions = await deleteMany('classSessions', { generationId: args.generationId });
    results.timetableLocks = await deleteMany('timetableLocks', { generationId: args.generationId });
    results.generationSnapshots = await deleteMany('generationSnapshots', { generationId: args.generationId });

    if (lobbyRows.length > 0) {
      const lobbyIds = lobbyRows.map((l) => l._id);
      results.timetableLobbyMembers = await deleteMany('timetableLobbyMembers', {
        lobbyId: { $in: lobbyIds },
      });
      results.timetableLobbies = await deleteMany('timetableLobbies', {
        generationId: args.generationId,
      });
    } else {
      results.timetableLobbies = await deleteMany('timetableLobbies', {
        generationId: args.generationId,
      });
      results.timetableLobbyMembers = 0;
    }

    const totalDeleted = Object.values(results).reduce((sum, n) => sum + n, 0);

    console.info(
      JSON.stringify({
        scope: 'generation-reconcile',
        event: 'completed',
        deleted: results,
        totalDeleted,
        dryRun: false,
      }),
    );
  } finally {
    await client.close().catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
