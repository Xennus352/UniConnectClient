// =============================================================================
// scripts/seed-section-rooms.ts
//
// Idempotently seed the `sectionRooms` collection with the deterministic
// default mapping. Existing admin overrides are NEVER overwritten.
//
//   node --experimental-transform-types --env-file=.env.local \
//     scripts/seed-section-rooms.ts
//
// Safe to re-run: each pair is upserted with `$setOnInsert`, so a second run
// inserts nothing.
// =============================================================================

import { MongoClient } from 'mongodb';
import {
  resolveSectionRoomAssignments,
  sectionRoomId,
  SECTION_ROOMS_COLLECTION,
  type SectionRoomRow,
} from '../lib/section-rooms.ts';
import { loadSectionRoomState } from '../lib/section-rooms-service.ts';

const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB || 'uniconnect';
if (!uri) {
  console.error('MONGODB_URI is not set. Run with: node --experimental-transform-types --env-file=.env.local scripts/seed-section-rooms.ts');
  process.exit(1);
}

const client = new MongoClient(uri);
await client.connect();
const db = client.db(dbName);

try {
  const state = await loadSectionRoomState(db);
  const resolved = resolveSectionRoomAssignments(
    state.rooms,
    state.pairs,
    state.configuredRoomIdByKey,
  );
  const rows = db.collection<SectionRoomRow>(SECTION_ROOMS_COLLECTION);

  // Room ids are the natural conflict key for the admin PUT endpoint.
  await rows.createIndex({ roomId: 1 });

  let inserted = 0;
  let kept = 0;
  const missing: string[] = [];

  for (const { pair, room, source } of resolved) {
    if (source === 'CONFIGURED') {
      kept++;
      continue;
    }
    if (!room) {
      missing.push(`semester ${pair.semesterNo} / section ${pair.sectionName}`);
      continue;
    }

    const now = new Date();
    const doc: SectionRoomRow = {
      _id: sectionRoomId(pair.semesterId, pair.sectionId),
      semesterId: pair.semesterId,
      semesterNo: pair.semesterNo,
      sectionId: pair.sectionId,
      sectionName: pair.sectionName,
      roomId: room._id,
      roomNumber: room.roomNumber,
      building: room.building,
      capacity: room.capacity,
      createdAt: now,
      updatedAt: now,
    };
    const result = await rows.updateOne(
      { _id: doc._id },
      { $setOnInsert: doc },
      { upsert: true },
    );
    if (result.upsertedCount > 0) inserted++;
    else kept++;
  }

  console.log(`sectionRooms: ${inserted} inserted, ${kept} kept (override or already present)`);
  for (const { pair, room, source } of resolved) {
    console.log(
      `  sem${pair.semesterNo} ${pair.sectionName.padEnd(2)} -> ${room?.roomNumber ?? 'UNASSIGNED'} (${source})`,
    );
  }

  if (missing.length > 0) {
    console.error(`\nNo exclusive classroom left for: ${missing.join(', ')}`);
    process.exitCode = 1;
  }
} finally {
  await client.close();
}
