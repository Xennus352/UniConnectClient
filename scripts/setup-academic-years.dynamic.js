// ============================================================================
// scripts/setup-academic-years.dynamic.js
// Dynamically sets up academic years based on the actual date.
// Academic years run from November 1 to October 31.
//
// App convention: `_id` === termId (see /api/terms). Inserts are idempotent
// (upsert) and additive only — nothing is updated or deleted.
//
// Status policy: current academic year → ACTIVE, next academic year →
// UPCOMING. The regular base term and the teaching-assignment copy are
// managed by the rollover (npm run academic-year:rollover).
// ============================================================================

const { MongoClient } = require('mongodb');
const uri = 'mongodb://uniconnect:uniconnect@localhost:27017/uniconnect_clone?authSource=admin';

function getAcademicYearFromDate(date) {
  const year = date.getFullYear();
  const month = date.getMonth() + 1; // 1-12
  return month >= 11 ? year : year - 1;
}

function getAcademicYearStartDate(academicYear) {
  return `${academicYear}-11-01`;
}

function getAcademicYearEndDate(academicYear) {
  return `${academicYear + 1}-10-31`;
}

function generateTermRows(academicYear, currentAcademicYear) {
  const startDate = getAcademicYearStartDate(academicYear);
  const endDate = getAcademicYearEndDate(academicYear);
  const status = academicYear === currentAcademicYear ? 'ACTIVE' : 'UPCOMING';
  return [
    { _id: `term-midterm-${academicYear}-${academicYear + 1}`, academicYear, startDate, endDate, status, examTypeId: 'exam-type-midterm' },
    { _id: `term-final-${academicYear}-${academicYear + 1}`,   academicYear, startDate, endDate, status, examTypeId: 'exam-type-final' },
  ];
}

async function main() {
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const terms = client.db('uniconnect_clone').collection('academicTerms');

    const now = new Date();
    const currentAY = getAcademicYearFromDate(now);
    console.log('🚀 Academic Year Setup Tool');
    console.log('============================\n');
    console.log(`Current date: ${now.toISOString()}`);
    console.log(`Current academic year: ${currentAY}`);
    console.log(`Range: ${getAcademicYearStartDate(currentAY)} → ${getAcademicYearEndDate(currentAY)}\n`);

    let inserted = 0;
    let existing = 0;
    for (const ay of [currentAY, currentAY + 1]) {
      const rows = generateTermRows(ay, currentAY);
      for (const row of rows) {
        const r = await terms.updateOne(
          { _id: row._id },
          { $setOnInsert: row },
          { upsert: true },
        );
        if (r.upsertedCount > 0) {
          inserted++;
          console.log(`INSERT ${row._id}`);
        } else {
          existing++;
          console.log(`EXISTS ${row._id} (unchanged)`);
        }
      }
    }

    console.log(`\nDone. inserted=${inserted}, existing=${existing}`);
    console.log('\nAll terms now:');
    for (const t of await terms.find({}).sort({ startDate: 1 }).toArray()) {
      console.log(' -', t._id, '| ay', t.academicYear, '|', t.status, '|', t.examTypeId ?? '(no examTypeId)', '|', t.startDate, '→', t.endDate);
    }
  } catch (error) {
    console.error('❌ Error:', error);
    process.exitCode = 1;
  } finally {
    await client.close();
  }
}

main();
