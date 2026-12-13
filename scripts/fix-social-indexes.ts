// ============================================================================
// scripts/fix-social-indexes.ts
//
// Fix incorrect MongoDB indexes on postLikes and activityLikes collections.
// The indexes were created with camelCase field names (postId, userEmail, activityId)
// but the application code uses snake_case (post_id, user_email, activity_id).
// ============================================================================

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { loadEnvConfig } = require('@next/env') as typeof import('@next/env');
loadEnvConfig(process.cwd(), process.env.NODE_ENV !== 'production');

import { MongoClient, Db } from 'mongodb';

interface IndexInfo {
  name: string;
  key: Record<string, 1 | -1>;
  unique?: boolean;
}

async function fixSocialIndexes(db: Db, dryRun = false): Promise<{ ok: boolean; report: any[] }> {
  const report: any[] = [];
  const collections = ['postLikes', 'activityLikes'];

  for (const collName of collections) {
    const collection = db.collection(collName);
    const indexes = await collection.indexes();
    
    console.log(`\n--- Checking ${collName} ---`);
    console.log(`Current indexes: ${indexes.map(i => i.name).join(', ')}`);

    // Find problematic indexes (camelCase field names)
    const problematicIndexes = indexes.filter(idx => {
      const keys = Object.keys(idx.key);
      return keys.some(k => k === 'postId' || k === 'userEmail' || k === 'activityId');
    });

    if (problematicIndexes.length === 0) {
      console.log(`No problematic indexes found on ${collName}`);
      report.push({ collection: collName, status: 'no_action_needed', indexes: indexes.map(i => i.name) });
      continue;
    }

    // Drop problematic indexes
    for (const idx of problematicIndexes) {
      console.log(`Dropping index ${idx.name} on ${collName} (keys: ${JSON.stringify(idx.key)})`);
      if (!dryRun) {
        try {
          await collection.dropIndex(idx.name);
          console.log(`  ✓ Dropped ${idx.name}`);
          report.push({ collection: collName, action: 'dropped', index: idx.name, keys: idx.key });
        } catch (err) {
          console.error(`  ✗ Failed to drop ${idx.name}:`, err);
          report.push({ collection: collName, action: 'drop_failed', index: idx.name, error: String(err) });
        }
      } else {
        report.push({ collection: collName, action: 'would_drop', index: idx.name, keys: idx.key });
      }
    }

    // Create correct indexes with snake_case field names
    const correctIndexes: IndexInfo[] = collName === 'postLikes' 
      ? [
          { name: 'post_id_1_user_email_1_unique', key: { post_id: 1, user_email: 1 }, unique: true },
          { name: 'post_id_1_created_at_-1', key: { post_id: 1, created_at: -1 } },
        ]
      : [
          { name: 'activity_id_1_user_email_1_unique', key: { activity_id: 1, user_email: 1 }, unique: true },
          { name: 'activity_id_1_created_at_-1', key: { activity_id: 1, created_at: -1 } },
        ];

    for (const idxDef of correctIndexes) {
      // Check if correct index already exists
      const exists = indexes.some(i => i.name === idxDef.name);
      if (exists) {
        console.log(`Correct index ${idxDef.name} already exists on ${collName}`);
        report.push({ collection: collName, action: 'already_exists', index: idxDef.name });
        continue;
      }

      console.log(`Creating index ${idxDef.name} on ${collName} (keys: ${JSON.stringify(idxDef.key)}${idxDef.unique ? ', unique: true' : ''})`);
      if (!dryRun) {
        try {
          await collection.createIndex(idxDef.key, {
            name: idxDef.name,
            ...(idxDef.unique ? { unique: true } : {}),
          });
          console.log(`  ✓ Created ${idxDef.name}`);
          report.push({ collection: collName, action: 'created', index: idxDef.name, keys: idxDef.key, unique: idxDef.unique });
        } catch (err) {
          console.error(`  ✗ Failed to create ${idxDef.name}:`, err);
          report.push({ collection: collName, action: 'create_failed', index: idxDef.name, error: String(err) });
        }
      } else {
        report.push({ collection: collName, action: 'would_create', index: idxDef.name, keys: idxDef.key, unique: idxDef.unique });
      }
    }
  }

  const hasErrors = report.some(r => r.action === 'drop_failed' || r.action === 'create_failed');
  return { ok: !hasErrors, report };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const allowProduction = args.includes('--allow-production');

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error(JSON.stringify({ ok: false, error: 'MONGODB_URI is not set.' }));
    process.exit(1);
  }

  const dbName = process.env.MONGODB_DB || 'uniconnect';
  
  // Safety check for production
  if (dbName === 'uniconnect' && !allowProduction) {
    console.error(JSON.stringify({
      ok: false,
      error: `Refusing to run on production database '${dbName}' without --allow-production flag.`,
    }));
    process.exit(1);
  }

  console.log(`Connecting to MongoDB: ${dbName} (dryRun: ${dryRun})`);

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  try {
    const db = client.db(dbName);
    const result = await fixSocialIndexes(db, dryRun);
    console.log('\n=== SUMMARY ===');
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});