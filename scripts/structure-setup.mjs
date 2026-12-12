// ============================================================================
// UniConnect — MongoDB structure-only setup.
//
// Creates every missing collection, required indexes, uniqueness rules, and
// schema validators based on the real application model (lib/mongo.ts COL,
// scripts/seed.mjs, route query patterns). Preserves existing data: no
// document writes, no drops, no credential changes.
//
//   node --env-file=.env.local scripts/structure-setup.mjs
//
// Idempotent: safe to re-run. Existing collections/indexes are left untouched.
// ============================================================================
import { MongoClient } from 'mongodb';

const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB || 'uniconnect';
if (!uri) {
  console.error('MONGODB_URI is not set. Run with: node --env-file=.env.local scripts/structure-setup.mjs');
  process.exit(1);
}

/** Every collection name the app uses (centralised from lib/mongo.ts COL). */
const COLLECTIONS = [
  'roles', 'users', 'organizationalUnits', 'positions', 'staff',
  'staffPositionAssignments', 'majors', 'semesters', 'sections',
  'academicTerms', 'students', 'courses', 'courseMeetingRequirements',
  'timeSlots', 'rooms', 'teachingAssignments', 'teachingAssignmentGroups',
  'generationSessions', 'classSchedules', 'classSessions', 'attendance',
  'timetableLobbies', 'examTypes', 'resultBatches', 'examResultDocuments',
  'timetableLocks', 'generationSnapshots',
  'posts', 'postLikes', 'postComments', 'postShares',
  'conversations', 'chatMessages', 'messageReads',
  'notifications', 'userPresence',
  'events', 'eventRegistrations',
  'activities', 'activityLikes', 'activityComments', 'activityShares',
  'examResults', 'examResultBatches',
];

/**
 * Authoritative index requirements.
 * Keys derived from scripts/seed.mjs (lines 596-624) plus route usage
 * analysis for collections not covered by the seed.
 */
const INDEXES = {
  users: [{ keys: { email: 1 }, options: { unique: true } }],
  students: [{ keys: { rollNo: 1 }, options: { unique: true } }],
  staff: [{ keys: { staffNo: 1 }, options: { unique: true } }],
  courses: [{ keys: { courseCode: 1 }, options: { unique: true } }],
  organizationalUnits: [{ keys: { unitCode: 1 }, options: { unique: true } }],
  rooms: [
    { keys: { building: 1, roomNumber: 1 }, options: { unique: true } },
    { keys: { roomType: 1, building: 1, capacity: 1 } },
    { keys: { isActive: 1 } },
  ],
  posts: [
    { keys: { status: 1, createdAt: -1 } },
    { keys: { authorEmail: 1 } },
  ],
  postLikes: [{ keys: { postId: 1, userEmail: 1 }, options: { unique: true } }],
  postComments: [{ keys: { postId: 1, createdAt: 1 } }],
  conversations: [{ keys: { lastMessageAt: -1 } }],
  chatMessages: [{ keys: { conversationId: 1, createdAt: 1 } }],
  notifications: [{ keys: { recipientEmail: 1, createdAt: -1 } }],
  activities: [{ keys: { createdAt: -1 } }],
  activityLikes: [{ keys: { activityId: 1, userEmail: 1 }, options: { unique: true } }],
  events: [{ keys: { eventDate: -1 } }],
  eventRegistrations: [{ keys: { eventId: 1, userEmail: 1 }, options: { unique: true } }],
  examResults: [{ keys: { recipientEmail: 1, createdAt: -1 } }],
  classSchedules: [
    { keys: { generationId: 1 } },
    { keys: { termId: 1, dayOfWeek: 1 } },
    { keys: { roomId: 1, dayOfWeek: 1 } },
    { keys: { teachingAssignmentId: 1 } },
    { keys: { teachingGroupId: 1 } },
  ],
  classSessions: [{ keys: { scheduleId: 1, sessionDate: 1 }, options: { unique: true } }],
  attendance: [{ keys: { sessionId: 1, studentId: 1 }, options: { unique: true } }],
  // Missing collections — indexes from route usage analysis:
  // timetableLobbies: findOne({termId, status}), updateMany/deleteMany({generationId})
  timetableLobbies: [
    { keys: { termId: 1, status: 1 } },
    { keys: { generationId: 1 } },
  ],
  // examResultBatches: find({status}), find({exam_type}), find().sort({created_at:-1})
  examResultBatches: [
    { keys: { created_at: -1 } },
    { keys: { status: 1 } },
    { keys: { exam_type: 1 } },
  ],
  // examResultDocuments: countDocuments({studentId})
  examResultDocuments: [{ keys: { studentId: 1 } }],
  // timetableLocks / generationSnapshots: deleteMany({generationId})
  timetableLocks: [{ keys: { generationId: 1 } }],
  generationSnapshots: [{ keys: { generationId: 1 } }],
  // postShares: insertOne({post_id, sharer_email, ...}); queried by post_id
  postShares: [{ keys: { post_id: 1 } }],
  // messageReads: find({conversation_id, reader_email, message_id}), find({conversation_id}).sort({read_at})
  messageReads: [{ keys: { conversation_id: 1, reader_email: 1, read_at: 1 } }],
  // activityComments: find({activity_id}).sort({created_at})
  activityComments: [{ keys: { activity_id: 1, created_at: 1 } }],
};

/**
 * Schema validators (validationLevel: 'moderate' — safe for existing data;
 * inserts must match, updates only validated when the document already matches).
 * additionalProperties: true keeps them permissive.
 */
const VALIDATORS = {
  users: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['email', 'passwordHash', 'roleName'],
      properties: {
        _id: { bsonType: 'string' },
        email: { bsonType: 'string' },
        passwordHash: { bsonType: 'string' },
        roleName: { enum: ['SYSTEM_ADMIN', 'STAFF', 'STUDENT'] },
        isActive: { bsonType: 'bool' },
        registrationStatus: { bsonType: 'string' },
        failedLoginAttempts: { bsonType: ['int', 'long', 'double', 'decimal'] },
        accountLockedUntil: { bsonType: ['date', 'null'] },
        lastLogin: { bsonType: ['date', 'null'] },
        createdAt: { bsonType: ['date', 'string'] },
        updatedAt: { bsonType: ['date', 'string'] },
      },
      additionalProperties: true,
    },
  },
  students: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'rollNo', 'studentName'],
      properties: {
        _id: { bsonType: 'string' },
        userId: { bsonType: 'string' },
        rollNo: { bsonType: 'string' },
        studentName: { bsonType: 'string' },
        phoneNo: { bsonType: ['string', 'null'] },
        address: { bsonType: ['string', 'null'] },
        batchYear: { bsonType: ['int', 'long', 'double', 'decimal', 'null'] },
        majorId: { bsonType: 'string' },
        majorCode: { bsonType: 'string' },
        semesterId: { bsonType: 'string' },
        semesterNo: { bsonType: ['int', 'long', 'double', 'decimal'] },
        sectionId: { bsonType: 'string' },
        sectionName: { bsonType: 'string' },
        termId: { bsonType: 'string' },
        createdAt: { bsonType: ['date', 'string'] },
        updatedAt: { bsonType: ['date', 'string'] },
      },
      additionalProperties: true,
    },
  },
  staff: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['userId', 'staffNo', 'staffName'],
      properties: {
        _id: { bsonType: 'string' },
        userId: { bsonType: 'string' },
        staffNo: { bsonType: 'string' },
        staffName: { bsonType: 'string' },
        phoneNo: { bsonType: ['string', 'null'] },
        batchYear: { bsonType: ['int', 'long', 'double', 'decimal', 'null'] },
        address: { bsonType: ['string', 'null'] },
        unitId: { bsonType: 'string' },
        unitName: { bsonType: 'string' },
        joinedAt: { bsonType: ['string', 'null'] },
        leftDate: { bsonType: ['string', 'null'] },
        positions: { bsonType: 'array', items: { bsonType: 'string' } },
        createdAt: { bsonType: ['date', 'string'] },
        updatedAt: { bsonType: ['date', 'string'] },
      },
      additionalProperties: true,
    },
  },
  courses: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['courseCode', 'courseName'],
      properties: {
        _id: { bsonType: 'string' },
        unitId: { bsonType: 'string' },
        unitCode: { bsonType: 'string' },
        courseCode: { bsonType: 'string' },
        courseName: { bsonType: 'string' },
        creditUnit: { bsonType: ['int', 'long', 'double', 'decimal', 'null'] },
        majorId: { bsonType: 'string' },
        majorCode: { bsonType: 'string' },
        semesterId: { bsonType: 'string' },
        semesterNo: { bsonType: ['int', 'long', 'double', 'decimal'] },
        isRequired: { bsonType: 'bool' },
        displayOrder: { bsonType: ['int', 'long', 'double', 'decimal'] },
        createdAt: { bsonType: ['date', 'string'] },
        updatedAt: { bsonType: ['date', 'string'] },
      },
      additionalProperties: true,
    },
  },
  rooms: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['roomNumber', 'roomType', 'building', 'capacity'],
      properties: {
        _id: { bsonType: 'string' },
        roomNumber: { bsonType: 'string' },
        roomType: { enum: ['CLASS', 'LAB', 'THEATRE'] },
        building: { bsonType: 'string' },
        capacity: { bsonType: ['int', 'long', 'double', 'decimal'] },
        isActive: { bsonType: 'bool' },
        createdAt: { bsonType: ['date', 'string'] },
        updatedAt: { bsonType: ['date', 'string'] },
      },
      additionalProperties: true,
    },
  },
  classSessions: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['scheduleId', 'sessionDate'],
      properties: {
        _id: { bsonType: 'string' },
        scheduleId: { bsonType: 'string' },
        sessionDate: { bsonType: 'string' },
      },
      additionalProperties: true,
    },
  },
  attendance: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['sessionId', 'studentId'],
      properties: {
        _id: { bsonType: 'string' },
        sessionId: { bsonType: 'string' },
        studentId: { bsonType: 'string' },
      },
      additionalProperties: true,
    },
  },
};

const client = new MongoClient(uri);
await client.connect();
const db = client.db(dbName);

const existing = await db.listCollections().toArray();
const existingNames = new Set(existing.map((c) => c.name));

let createdCollections = 0;
let createdIndexes = 0;
let addedValidators = 0;

// ---------------------------------------------------------------------------
// 1. Create missing collections
// ---------------------------------------------------------------------------
for (const name of COLLECTIONS) {
  if (existingNames.has(name)) continue;
  await db.createCollection(name);
  createdCollections++;
  console.log(`  [collection] created: ${name}`);
}

// ---------------------------------------------------------------------------
// 2. Create missing indexes
// ---------------------------------------------------------------------------
for (const [collName, indexDefs] of Object.entries(INDEXES)) {
  const coll = db.collection(collName);
  const existingIndexes = await coll.indexes();
  // Build a set of existing key patterns to detect duplicates by key spec
  const existingKeyPatterns = new Set(
    existingIndexes.map((ix) => JSON.stringify(ix.key))
  );

  for (const { keys, options } of indexDefs) {
    const keyPattern = JSON.stringify(keys);
    if (existingKeyPatterns.has(keyPattern)) {
      console.log(`  [index] exists: ${collName} ${keyPattern}`);
      continue;
    }
    await coll.createIndex(keys, options);
    createdIndexes++;
    console.log(`  [index] created: ${collName} ${keyPattern} unique=${options?.unique ?? false}`);
  }
}

// ---------------------------------------------------------------------------
// 3. Add schema validators (moderate level — safe for existing data)
// ---------------------------------------------------------------------------
for (const [collName, validator] of Object.entries(VALIDATORS)) {
  if (!existingNames.has(collName)) continue;
  try {
    await db.command({
      collMod: collName,
      validator: validator,
      validationLevel: 'moderate',
    });
    addedValidators++;
    console.log(`  [validator] added: ${collName}`);
  } catch (e) {
    if (e.code === 'NamespaceNotFound' || e.code === 26) {
      console.log(`  [validator] skipped (collection missing): ${collName}`);
    } else {
      throw e;
    }
  }
}

console.log(`
============================================================================
Structure setup complete.
  Collections created: ${createdCollections}
  Indexes created:     ${createdIndexes}
  Validators added:    ${addedValidators}
============================================================================
`);

await client.close();
