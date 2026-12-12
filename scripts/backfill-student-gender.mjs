// ============================================================================
// scripts/backfill-student-gender.mjs
//
// Fills the `gender` field of the students collection for students that do
// not have one yet.
//
//   node --env-file=.env.local scripts/backfill-student-gender.mjs
//   (or:  npm run db:backfill-gender)
//
// Idempotent: only students without a gender are touched, and the value is
// derived deterministically (see scripts/student-gender.mjs). Pass --force to
// recompute every student.
// ============================================================================
import { MongoClient } from 'mongodb';
import { syntheticGender } from './student-gender.mjs';

const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB || 'uniconnect';
if (!uri) {
  console.error('MONGODB_URI is not set. Run with: node --env-file=.env.local scripts/backfill-student-gender.mjs');
  process.exit(1);
}

const FORCE = process.argv.includes('--force');

const client = new MongoClient(uri);
await client.connect();
const db = client.db(dbName);

const students = db.collection('students');
const filter = FORCE ? {} : { $or: [{ gender: { $exists: false } }, { gender: null }] };
const docs = await students.find(filter).toArray();

let updated = 0;
for (const doc of docs) {
  const gender = syntheticGender(doc.studentName, doc.rollNo);
  await students.updateOne({ _id: doc._id }, { $set: { gender, updatedAt: new Date() } });
  updated += 1;
}

const counts = await students
  .aggregate([{ $group: { _id: '$gender', n: { $sum: 1 } } }, { $sort: { _id: 1 } }])
  .toArray();

console.log(`gender backfill: ${updated} student(s) updated`);
console.log('distribution:', counts.map((c) => `${c._id ?? 'UNSPECIFIED'}=${c.n}`).join(', ') || 'none');

await client.close();
